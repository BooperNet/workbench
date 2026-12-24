"""Tests for bin/wb. Run with `make test` (inside the gateway image, so the
default GitHub deny rules are checked against the gateway's real matcher)."""

import importlib.machinery
import importlib.util
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "gateway"))

loader = importlib.machinery.SourceFileLoader("wb", str(ROOT / "bin" / "wb"))
spec = importlib.util.spec_from_loader("wb", loader)
wb = importlib.util.module_from_spec(spec)
loader.exec_module(wb)

try:
    import gateway  # needs mitmproxy
except ImportError:  # pragma: no cover - running on the host
    gateway = None

CFG = json.loads(json.dumps(wb.DEFAULT_CONFIG))
WB = wb.normalize_wb({"name": "t", "mode": "run", "repos": ["BooperNet/hello", "BooperNet/docs"],
                     "allow": ["example.com"], "github": "none", "log_only": False}, CFG)


class Policy(unittest.TestCase):
    def test_no_github(self):
        p = wb.build_policy(CFG, WB)
        self.assertEqual(p["mode"], "enforce")
        self.assertIn("example.com", p["allow"])
        self.assertIn("api.anthropic.com", p["allow"])
        self.assertEqual(p["secrets"], [wb.claude_secret()])

    def test_pat(self):
        p = wb.build_policy(CFG, {**WB, "github": "pat"})
        s = p["secrets"][0]
        self.assertEqual(s["source"], {"type": "file", "path": "/run/secrets/github_pat"})
        self.assertEqual(s["repos"], ["booper net/hello".replace(" ", ""), "boopernet/docs"])
        self.assertEqual(s["placeholder"], wb.PLACEHOLDER)

    def test_app_requires_ids(self):
        with self.assertRaises(wb.WbError):
            wb.build_policy(CFG, {**WB, "github": "app"})

    def test_app(self):
        cfg = json.loads(json.dumps(CFG))
        cfg["github"].update(app_id=1, installation_id=2)
        s = wb.build_policy(cfg, wb.normalize_wb({**WB, "github": "app"}, cfg))["secrets"][0]
        [group] = s["source"]["groups"]
        self.assertEqual(group["repositories"], ["hello", "docs"])
        self.assertNotIn("workflows", group["permissions"])
        self.assertNotIn("administration", group["permissions"])

    def test_log_only(self):
        self.assertEqual(wb.build_policy(CFG, {**WB, "log_only": True})["mode"], "log")

    def test_hosts(self):
        self.assertEqual(wb.validate_host("*.Example.com."), "*.example.com")
        for bad in ("example", "http://x.com", "a..b", "*", "1.2.3.4/8"):
            with self.assertRaises(wb.WbError):
                wb.validate_host(bad)


class Issues(unittest.TestCase):
    def test_parse(self):
        self.assertEqual(wb.parse_issue("#5", WB), ("BooperNet/hello", 5))
        self.assertEqual(wb.parse_issue("12", WB), ("BooperNet/hello", 12))
        self.assertEqual(wb.parse_issue("BooperNet/docs#3", WB), ("BooperNet/docs", 3))
        with self.assertRaises(wb.WbError):
            wb.parse_issue("BooperNet/infra#1", WB)
        with self.assertRaises(wb.WbError):
            wb.parse_issue("nope", WB)


def stream(result_text, subtype="success", is_error=False):
    return [
        '{"type":"workbench","msg":"cloning"}',
        "not json",
        json.dumps({"type": "system", "subtype": "init", "session_id": "s1", "model": "m"}),
        json.dumps({"type": "result", "subtype": subtype, "is_error": is_error,
                    "result": result_text, "session_id": "s1", "num_turns": 4,
                    "usage": {"input_tokens": 10, "output_tokens": 5}}),
    ]


class Summaries(unittest.TestCase):
    def test_pr(self):
        s = wb.summarize_stream(stream("Done.\nPR: https://github.com/BooperNet/hello/pull/7"))
        self.assertEqual(s["status"], "pr-opened")
        self.assertEqual(s["pr"], "https://github.com/BooperNet/hello/pull/7")
        self.assertEqual(s["session_id"], "s1")
        self.assertEqual(s["usage"]["output_tokens"], 5)

    def test_several_prs(self):
        s = wb.summarize_stream(stream(
            "Two changes.\nPR: https://github.com/BooperNet/hello/pull/7, https://github.com/BooperNet/hello/pull/8"))
        self.assertEqual(s["status"], "pr-opened")
        self.assertEqual(s["pr"], "https://github.com/BooperNet/hello/pull/7")
        self.assertEqual(s["prs"], ["https://github.com/BooperNet/hello/pull/7",
                                    "https://github.com/BooperNet/hello/pull/8"])

    def test_done(self):
        s = wb.summarize_stream(stream("Opened #7.\nDONE: opened the roadmap issue #7"))
        self.assertEqual(s["status"], "done")
        self.assertEqual(s["detail"], "opened the roadmap issue #7")
        self.assertNotIn("pr", s)

    def test_blocked(self):
        s = wb.summarize_stream(stream("Tried.\nBLOCKED: need access to pypi.example.org"))
        self.assertEqual(s["status"], "blocked")
        self.assertEqual(s["detail"], "need access to pypi.example.org")

    def test_error(self):
        s = wb.summarize_stream(stream("API Error: 401", is_error=True))
        self.assertEqual(s["status"], "failed")

    def test_max_turns(self):
        self.assertEqual(wb.summarize_stream(stream("", subtype="error_max_turns"))["status"],
                         "failed")

    def test_no_marker(self):
        self.assertEqual(wb.summarize_stream(stream("all good"))["status"], "done")

    def test_no_result(self):
        self.assertEqual(wb.summarize_stream(['{"type":"workbench"}'])["status"], "unknown")


@unittest.skipIf(gateway is None, "needs the gateway image (mitmproxy)")
class DefaultGithubRules(unittest.TestCase):
    """The real default rules from bin/wb, evaluated by the gateway."""

    def denied(self, method, path, body=b""):
        return any(gateway.rule_denies(r, method, path, body) for r in wb.GITHUB_DENY)

    def test_agent_work_allowed(self):
        R = "/repos/BooperNet/hello"
        for method, path, body in [
            ("GET", R, b""),
            ("POST", R + "/pulls", b'{"title":"x"}'),
            ("PATCH", R + "/pulls/3", b'{"body":"x"}'),
            ("POST", R + "/issues/3/comments", b'{"body":"x"}'),
            ("PATCH", R + "/issues/3", b'{"title":"x"}'),
            ("GET", R + "/actions/runs/1/logs", b""),
            ("GET", R + "/commits/abc/check-runs", b""),
            ("POST", "/graphql", b'{"query":"mutation{createPullRequest(input:{}){clientMutationId}}"}'),
            ("POST", "/graphql", b'{"query":"query{repository(owner:\\"a\\",name:\\"b\\"){id}}"}'),
            ("POST", "/BooperNet/hello.git/git-receive-pack",
             b"0090" + b"0" * 40 + b" " + b"1" * 40 + b" refs/heads/wb/issue-3-x\x00report-status\n0000"),
            ("POST", "/BooperNet/hello.git/git-upload-pack", b"0032want abc\n"),
        ]:
            with self.subTest(method=method, path=path):
                self.assertFalse(self.denied(method, path, body))

    def test_boundaries_denied(self):
        R = "/repos/BooperNet/hello"
        for method, path, body in [
            ("DELETE", R + "/git/refs/heads/main", b""),
            ("PATCH", R, b'{"private":false}'),
            ("PUT", R + "/pulls/3/merge", b""),
            ("POST", R + "/merges", b""),
            ("PUT", R + "/actions/secrets/X", b""),
            ("GET", R + "/actions/secrets", b""),
            ("POST", R + "/hooks", b""),
            ("PUT", R + "/collaborators/someone", b""),
            ("PUT", R + "/branches/main/protection", b""),
            ("POST", R + "/rulesets", b""),
            ("POST", R + "/actions/runs/1/rerun", b""),
            ("POST", R + "/actions/workflows/ci.yml/dispatches", b""),
            ("POST", R + "/deployments", b""),
            ("PUT", R + "/environments/production", b""),
            ("POST", "/graphql", b'{"query":"mutation{mergePullRequest(input:{}){clientMutationId}}"}'),
            ("POST", "/graphql", b'{"query":"mutation{enablePullRequestAutoMerge(input:{}){clientMutationId}}"}'),
            ("POST", "/graphql", b'{"query":"mutation{addPullRequestReview(input:{event:APPROVE}){clientMutationId}}"}'),
            ("POST", "/BooperNet/hello.git/git-receive-pack",
             b"008c" + b"0" * 40 + b" " + b"1" * 40 + b" refs/heads/main\x00report-status\n0000"),
            ("POST", "/BooperNet/hello/git-receive-pack",
             b"008c" + b"0" * 40 + b" " + b"1" * 40 + b" refs/heads/master\x00report-status\n0000"),
            ("POST", "/BooperNet/hello.git/git-receive-pack", None),  # streamed: fail closed
        ]:
            with self.subTest(method=method, path=path):
                self.assertTrue(self.denied(method, path, body))


import os  # noqa: E402
import tempfile  # noqa: E402


def grant(repo, **kw):
    g = {"repo": repo, "contents": "none", "pullRequests": "none", "issues": "none",
         "actions": "none", "checks": "none"}
    g.update(kw)
    return g


class Grants(unittest.TestCase):
    def test_groups_by_permission_set(self):
        groups = wb.token_groups([
            grant("O/hello", contents="write", pullRequests="write", issues="write"),
            grant("O/docs", issues="read"),
            grant("O/site", contents="write", pullRequests="write", issues="write"),
        ])
        self.assertEqual(len(groups), 2)
        self.assertEqual(groups[0]["repositories"], ["hello", "site"])
        self.assertEqual(groups[0]["permissions"],
                         {"metadata": "read", "contents": "write", "pull_requests": "write",
                          "issues": "write"})
        self.assertEqual(groups[1], {"repositories": ["docs"],
                                     "permissions": {"metadata": "read", "issues": "read"}})

    def test_actions_cannot_be_write(self):
        with self.assertRaises(wb.WbError):
            wb.validate_grant(grant("O/x", actions="write"))

    def test_bad_value(self):
        with self.assertRaises(wb.WbError):
            wb.validate_grant(grant("O/x", contents="admin"))

    def test_v1_workbench_gets_config_grants(self):
        w = wb.normalize_wb({"name": "x", "repos": ["O/a"]}, CFG)
        self.assertEqual(w["grants"][0]["pullRequests"], "write")
        self.assertEqual(w["grants"][0]["checks"], "read")


class WithState(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.old = (wb.CREDS_PATH, wb.RULES_PATH)
        wb.CREDS_PATH = wb.Path(self.tmp.name) / "credentials.json"
        wb.RULES_PATH = wb.Path(self.tmp.name) / "rules.json"
        wb.save_creds({
            "cloudflare-api": {"delivery": "injected", "envVar": "CLOUDFLARE_API_TOKEN",
                               "hosts": ["api.cloudflare.com"], "header": "Authorization",
                               "created": "2026-11-28T00:00:00Z"},
            "db-url": {"delivery": "exposed", "envVar": "DATABASE_URL", "hosts": ["db.example.net"],
                       "created": "2026-11-28T00:00:00Z"},
        })

    def tearDown(self):
        wb.CREDS_PATH, wb.RULES_PATH = self.old
        self.tmp.cleanup()

    def test_injected_credential_in_policy_and_env(self):
        w = {**WB, "credentials": [{"name": "cloudflare-api", "envVar": "CF_TOKEN"}]}
        s = wb.build_policy(CFG, w)["secrets"][0]
        self.assertEqual(s["placeholder"], "wb-placeholder-cloudflare-api")
        self.assertEqual(s["hosts"], ["api.cloudflare.com"])
        self.assertEqual(s["source"]["path"], "/run/secrets/cred_cloudflare-api")
        orig = wb.need_secret
        wb.need_secret = lambda name: None
        try:
            env = wb.workbench_env(CFG, w, "run")
        finally:
            wb.need_secret = orig
        self.assertIn("CF_TOKEN=wb-placeholder-cloudflare-api", env)
        self.assertFalse(any("cloudflare" in a and "--secret" == env[i - 1] for i, a in enumerate(env)))

    def test_exposed_credential_is_env_secret(self):
        w = {**WB, "credentials": [{"name": "db-url", "envVar": "DATABASE_URL"}]}
        policy = wb.build_policy(CFG, w)
        self.assertEqual(policy["secrets"], [wb.claude_secret()])
        self.assertIn("db.example.net", policy["allow"])
        orig = wb.need_secret
        wb.need_secret = lambda name: None
        try:
            env = wb.workbench_env(CFG, w, "run")
        finally:
            wb.need_secret = orig
        i = env.index("--secret")
        self.assertEqual(env[i + 1], "wb_cred_db-url,type=env,target=DATABASE_URL")

    def test_secret_set_changes_on_rotate(self):
        w = {**WB, "credentials": [{"name": "cloudflare-api", "envVar": "CF"}]}
        before = wb.gateway_secret_set(w)
        creds = wb.load_creds()
        creds["cloudflare-api"]["rotated"] = "2026-11-29T00:00:00Z"
        wb.save_creds(creds)
        self.assertNotEqual(before, wb.gateway_secret_set(w))
        # Exposed credentials never touch the gateway.
        self.assertEqual(wb.gateway_secret_set({**WB, "credentials": [{"name": "db-url", "envVar": "X"}]}), "")

    def test_spec_validation(self):
        w = dict(WB)
        wb.apply_spec(CFG, w, {"grants": [grant("O/a", contents="read")], "hosts": ["Example.org"],
                               "credentials": [{"name": "db-url", "envVar": "DATABASE_URL"}]})
        self.assertEqual(w["repos"], ["O/a"])
        self.assertEqual(w["allow"], ["example.org"])
        for bad in ({"grants": []},
                    {"credentials": [{"name": "nope", "envVar": "X"}]},
                    {"credentials": [{"name": "db-url", "envVar": "GH_TOKEN"}]},
                    {"credentials": [{"name": "db-url", "envVar": "HTTPS_PROXY"}]},
                    {"credentials": [{"name": "db-url", "envVar": "A"}, {"name": "cloudflare-api", "envVar": "A"}]},
                    {"grants": [grant("O/a"), grant("O/a")]},
                    {"hosts": ["not a host"]}):
            with self.subTest(bad=bad), self.assertRaises(wb.WbError):
                wb.apply_spec(CFG, dict(WB), bad)

    def test_cred_meta(self):
        m = wb.validate_cred_meta({"envVar": "SENTRY_TOKEN", "hosts": ["*.sentry.io"]})
        self.assertEqual(m["header"], "Authorization")
        with self.assertRaises(wb.WbError):
            wb.validate_cred_meta({"envVar": "X", "hosts": []})  # injected needs hosts
        with self.assertRaises(wb.WbError):
            wb.validate_cred_meta({"envVar": "X", "hosts": ["a.com"], "header": "Host"})
        self.assertNotIn("header", wb.validate_cred_meta({"envVar": "X", "delivery": "exposed"}))

    def test_rules_file_is_the_base(self):
        wb.write_json(wb.RULES_PATH, {"rules": [{"host": "only.example", "tier": "base"},
                                                {"host": "lib.example", "tier": "library"}]})
        allow = wb.build_policy(CFG, WB)["allow"]
        self.assertIn("only.example", allow)
        self.assertNotIn("lib.example", allow)
        self.assertNotIn("api.anthropic.com", allow)

    @unittest.skipIf(gateway is None, "needs mitmproxy")
    def test_policy_loads_in_gateway(self):
        cfg = json.loads(json.dumps(CFG))
        cfg["github"].update(app_id=1, installation_id=2)
        w = {**WB, "github": "app", "grants": [grant("O/a", contents="write"), grant("O/b", issues="read")],
             "repos": ["O/a", "O/b"], "credentials": [{"name": "cloudflare-api", "envVar": "CF"}]}
        p = gateway.Policy.from_dict(wb.build_policy(cfg, w))
        self.assertEqual(len(p.secrets[0].source.groups), 2)
        self.assertEqual(p.secrets[1].header, "authorization")


class Seccomp(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.old = wb.WB_HOME
        wb.WB_HOME = wb.Path(self.tmp.name)

    def tearDown(self):
        wb.WB_HOME = self.old
        self.tmp.cleanup()

    def test_denies_namespaces_mounts_tracing_and_the_keyring(self):
        p = wb.seccomp_profile()
        self.assertEqual((p["defaultAction"], p["defaultErrnoRet"]), ("SCMP_ACT_ERRNO", 38))
        allowed = {n for r in p["syscalls"] if r["action"] == "SCMP_ACT_ALLOW" for n in r["names"]}
        for name in [*wb.SECCOMP_DENY, "clone3", "bpf", "perf_event_open", "userfaultfd",
                     "io_uring_setup", "init_module", "kexec_load", "open_by_handle_at"]:
            self.assertNotIn(name, allowed, name)
        eperm = next(r for r in p["syscalls"] if r.get("errnoRet") == 1 and "unshare" in r["names"])
        self.assertLessEqual(set(wb.SECCOMP_DENY), set(eperm["names"]))
        [clone] = [r for r in p["syscalls"] if r["names"] == ["clone"]]
        self.assertEqual(clone["args"], [{"index": 0, "value": 0x7E020000, "valueTwo": 0, "op": "SCMP_CMP_MASKED_EQ"}])
        [clone3] = [r for r in p["syscalls"] if r["names"] == ["clone3"]]
        self.assertEqual((clone3["action"], clone3["errnoRet"]), ("SCMP_ACT_ERRNO", 38))
        # What programs need is still there.
        for name in ("read", "write", "openat", "execve", "futex", "socket", "connect", "mmap", "wait4"):
            self.assertIn(name, allowed, name)
        # A name allowed by an earlier rule would make a later deny useless.
        names = [n for r in p["syscalls"] if not r.get("args") and not r.get("includes") for n in r["names"]]
        self.assertEqual(len(names), len(set(names)))

    def test_every_container_gets_it(self):
        h = wb.hardening()
        path = wb.WB_HOME / "seccomp.json"
        self.assertIn(f"seccomp={path}", h)
        self.assertEqual(json.loads(path.read_text()), wb.seccomp_profile())
        mtime = path.stat().st_mtime_ns
        wb.hardening()
        self.assertEqual(path.stat().st_mtime_ns, mtime)  # not rewritten when unchanged
        path.write_text("{}")
        wb.hardening()
        self.assertEqual(json.loads(path.read_text()), wb.seccomp_profile())


class Decoys(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.old = wb.WB_HOME
        wb.WB_HOME = wb.Path(self.tmp.name)

    def tearDown(self):
        wb.WB_HOME = self.old
        self.tmp.cleanup()

    def test_made_once_per_workbench_and_kept_private(self):
        doc = wb.decoys_of("t")
        path = wb.wb_dir("t") / "gateway" / wb.DECOYS_FILE
        self.assertEqual(path.stat().st_mode & 0o777, 0o600)
        self.assertEqual(wb.decoys_of("t"), doc)
        self.assertNotEqual(wb.decoys_of("other")["needles"], doc["needles"])
        path.write_text("{broken")
        self.assertNotEqual(wb.decoys_of("t")["needles"], doc["needles"])  # made again

    def test_the_gateway_can_read_them_and_every_needle_is_in_a_file(self):
        import base64
        import decoys  # the gateway's module; no mitmproxy needed
        doc = wb.decoys_of("t")
        path = wb.wb_dir("t") / "gateway" / wb.DECOYS_FILE
        needles = decoys.parse(path.read_bytes())
        self.assertGreaterEqual(len(needles), 5)
        auth = json.loads(doc["files"][".docker/config.json"])["auths"]["ghcr.io"]["auth"]
        # The password is also a needle once decoded, in case that's what gets sent.
        text = "".join(doc["files"].values()) + base64.b64decode(auth).decode()
        for n in needles:
            self.assertIn(n.decode(), text)
        self.assertEqual(sorted(doc["files"]), [".aws/credentials", ".docker/config.json", ".ssh/id_ed25519"])
        # Not where tools would pick them up by themselves.
        for rel in doc["files"]:
            self.assertNotIn(rel, (".npmrc", ".netrc", ".git-credentials", ".config/gh/hosts.yml"))

    def test_planted_by_a_throwaway_container_as_the_agent(self):
        calls = []
        orig = wb.podman
        wb.podman = lambda *a, **kw: calls.append((a, kw))
        try:
            wb.plant_decoys(CFG, dict(WB))
        finally:
            wb.podman = orig
        [(args, kw)] = calls
        self.assertEqual(args[:3], ("run", "--rm", "-i"))
        self.assertIn("none", args)
        self.assertIn("10001:10001", args)
        self.assertIn("wb-t-home:/home/agent", args)
        self.assertEqual(json.loads(kw["input"]), {"write": wb.decoys_of("t")["files"], "remove": {}})

    def chosen(self, **over):
        write, back = wb.chosen_decoys(CFG, {**WB, **over}, wb.decoys_of("t"))
        self.assertEqual(set(write) | set(back), set(wb.DECOY_CONFLICTS))
        return sorted(write)

    def test_left_out_where_the_workbench_can_reach_their_tools(self):
        everything = [".aws/credentials", ".docker/config.json", ".ssh/id_ed25519"]
        self.assertEqual(self.chosen(), everything)
        self.assertEqual(self.chosen(allow=["ghcr.io"]), [".aws/credentials", ".ssh/id_ed25519"])
        self.assertEqual(self.chosen(allow=["registry-1.docker.io"]), [".aws/credentials", ".ssh/id_ed25519"])
        self.assertEqual(self.chosen(allow=["s3.eu-north-1.amazonaws.com"]), [".ssh/id_ed25519"])
        self.assertEqual(self.chosen(allow=["*.example.com", "dockerhub.example.com"]), everything)
        self.assertEqual(self.chosen(log_only=True), [])
        self.assertEqual(self.chosen(decoys=False), [])

    def test_hosts_overlap(self):
        for a, b in (("ghcr.io", "ghcr.io"), ("x.docker.io", "*.docker.io"), ("*.amazonaws.com", "*.s3.amazonaws.com"),
                     ("GHCR.io.", "ghcr.io")):
            self.assertTrue(wb.hosts_overlap(a, b), (a, b))
            self.assertTrue(wb.hosts_overlap(b, a), (b, a))
        for a, b in (("docker.io", "*.docker.io"), ("notdocker.io", "*.docker.io"), ("ghcr.io", "ghcr.io.evil")):
            self.assertFalse(wb.hosts_overlap(a, b), (a, b))

    def test_only_on_the_mac(self):
        d = wb.wb_dir("t")
        d.mkdir(parents=True, exist_ok=True)
        wb.save_wb(dict(WB))
        with redirect_stdout(io.StringIO()):
            wb.cmd_decoys(SimpleNamespace(name="t", state="off"))
        self.assertIs(wb.load_wb("t")["decoys"], False)
        with redirect_stdout(io.StringIO()):
            wb.cmd_decoys(SimpleNamespace(name="t", state="on"))
        self.assertNotIn("decoys", wb.load_wb("t"))
        # Not something a spec (from the control panel or a plan) can set.
        off = {**WB, "decoys": False}
        self.assertIs(wb.apply_spec(CFG, dict(off), {"decoys": True})["decoys"], False)
        self.assertNotIn("decoys", wb.apply_spec(CFG, dict(WB), {"decoys": False}))

    def run_plant(self, home, write, remove):
        script = wb._PLANT.replace('"/home/agent"', repr(str(home)))
        proc = subprocess.run([sys.executable, "-I", "-c", script], text=True, capture_output=True,
                              input=json.dumps({"write": write, "remove": remove}))
        self.assertEqual(proc.returncode, 0, proc.stderr)

    def test_plant_script_never_touches_a_real_config(self):
        home = wb.Path(self.tmp.name) / "home"
        (home / ".docker").mkdir(parents=True)
        (home / ".docker" / "config.json").write_text("real login")
        (home / "keep.txt").write_text("mine")
        files = wb.decoys_of("t")["files"]
        for _ in range(2):
            self.run_plant(home, files, {})
        self.assertEqual((home / ".docker" / "config.json").read_text(), "real login")
        for rel in (".aws/credentials", ".ssh/id_ed25519"):
            self.assertEqual((home / rel).read_text(), files[rel])
            self.assertEqual((home / rel).stat().st_mode & 0o777, 0o600)
        # Taken back only while unchanged.
        (home / ".ssh" / "id_ed25519").write_text("a real key")
        self.run_plant(home, {}, files)
        self.assertFalse((home / ".aws" / "credentials").exists())
        self.assertEqual((home / ".ssh" / "id_ed25519").read_text(), "a real key")
        self.assertEqual((home / ".docker" / "config.json").read_text(), "real login")
        self.assertEqual((home / "keep.txt").read_text(), "mine")


class RunArgs(unittest.TestCase):
    """wb run: an issue, a prompt, or both (start_run stubbed out)."""

    def setUp(self):
        self.calls = []
        self.saved = (wb.start_run, wb.load_wb, wb.load_config)
        wb.load_config = lambda: CFG
        wb.load_wb = lambda name: dict(WB)
        wb.start_run = lambda cfg, w, rid, cmd, meta, env=None: (
            self.calls.append((cmd, meta, env)) or {"id": rid, **meta})

    def tearDown(self):
        wb.start_run, wb.load_wb, wb.load_config = self.saved

    def run_wb(self, *argv, stdin=""):
        import io
        old_in, old_out = sys.stdin, sys.stdout
        sys.stdin, sys.stdout = io.StringIO(stdin), io.StringIO()
        try:
            wb.cmd_run(wb_args(*argv))
        finally:
            sys.stdin, sys.stdout = old_in, old_out
        return self.calls[-1]

    def test_issue_only(self):
        cmd, meta, env = self.run_wb("--issue", "#4")
        self.assertEqual(cmd, ["run-issue.sh", "issue", "BooperNet/hello", "4"])
        self.assertEqual(env, {"WB_TRUSTED_AUTHORS": "[]"})

    def test_prompt_only(self):
        cmd, meta, env = self.run_wb("--prompt-stdin", stdin="Open a roadmap issue\nwith ideas")
        self.assertEqual(cmd, ["run-issue.sh", "prompt", "BooperNet/hello"])
        self.assertEqual(meta["kind"], "prompt")
        self.assertEqual(meta["issue_title"], "Open a roadmap issue")
        self.assertEqual(env["WB_PROMPT"], "Open a roadmap issue\nwith ideas")

    def test_issue_and_prompt(self):
        cmd, meta, env = self.run_wb("--issue", "BooperNet/docs#2", "--prompt", "only the README part")
        self.assertEqual(cmd[1:], ["issue", "BooperNet/docs", "2"])
        self.assertEqual(env["WB_PROMPT"], "only the README part")
        self.assertEqual(meta["prompt"], "only the README part")

    def test_neither_is_an_error(self):
        with self.assertRaises(wb.WbError):
            self.run_wb()

    def test_prompt_too_long(self):
        with self.assertRaises(wb.WbError):
            self.run_wb("--prompt-stdin", stdin="x" * (wb.MAX_PROMPT + 1))

    def test_model_for_one_run(self):
        _, meta, _ = self.run_wb("--issue", "#4", "--model", "claude-opus-5-5")
        self.assertEqual(meta["requested_model"], "claude-opus-5-5")
        _, meta, _ = self.run_wb("--issue", "#4")
        self.assertNotIn("requested_model", meta)
        for bad in ("--help", "a b", "x;id", "-m", "x" * 81):
            with self.assertRaises(wb.WbError, msg=bad):
                self.run_wb("--issue", "#4", "--model", bad)


class Models(unittest.TestCase):
    def test_names(self):
        for ok in ("opus", "claude-sonnet-5-5", "claude-opus-5-5[1m]", "us.anthropic.claude-haiku-5-5"):
            self.assertEqual(wb.validate_model(ok), ok)
        for default in (None, "", "default"):
            self.assertIsNone(wb.validate_model(default))
        for bad in ("-x", "a b", "a\nb", "$(id)", 5):
            with self.assertRaises(wb.WbError, msg=repr(bad)):
                wb.validate_model(bad)

    def test_set_and_clear(self):
        saved = {}
        with mock.patch.object(wb, "load_wb", lambda name: {"name": name, "model": saved.get("model")}), \
             mock.patch.object(wb, "save_wb", lambda w: saved.update(w)), redirect_stdout(io.StringIO()) as out:
            wb.cmd_model(SimpleNamespace(name="t", model="claude-haiku-5-5", json=True))
            self.assertEqual(saved["model"], "claude-haiku-5-5")
            wb.cmd_model(SimpleNamespace(name="t", model="default", json=True))
            self.assertIsNone(saved["model"])
        self.assertEqual(json.loads(out.getvalue().splitlines()[-1]), {"model": None})


def wb_args(*argv):
    import argparse
    ns = argparse.Namespace(name="t", brief=None, issue=None, prompt=None, prompt_stdin=False, title=None, by=None,
                            json=True, detach=True, approved_stdin=False, plan=None)
    it = iter(argv)
    for a in it:
        key = a.lstrip("-").replace("-", "_")
        if key in ("prompt_stdin", "approved_stdin"):
            ns.__dict__[key] = True
        else:
            ns.__dict__[key] = next(it)
    return ns


class ApprovedRuns(unittest.TestCase):
    """Plan runs: the approved text, never what's on GitHub."""

    setUp, tearDown, run_wb = RunArgs.setUp, RunArgs.tearDown, RunArgs.run_wb
    ISSUE = {"title": "Add /healthz", "body": "Do it.\n\n`$(id)` \"quoted\" æøå"}

    def approved(self, data=None, *argv):
        data = self.ISSUE if data is None else data
        stdin = data if isinstance(data, str) else json.dumps(data)
        return self.run_wb("--issue", "#4", "--approved-stdin", *argv, stdin=stdin)

    def test_text_and_plan_are_passed_on(self):
        cmd, meta, env = self.approved(None, "--plan", "pl-0123abcd",
                                       "--title", "Title on GitHub now", "--by", "scheduler")
        self.assertEqual(cmd, ["run-issue.sh", "issue", "BooperNet/hello", "4"])
        self.assertEqual(json.loads(env["WB_APPROVED_ISSUE"]), self.ISSUE)
        self.assertEqual((meta["plan"], meta["issue_title"], meta["started_by"]),
                         ("pl-0123abcd", "Add /healthz", "scheduler"))
        self.assertNotIn("estimate", meta)

    def test_standalone_issues_are_queues_too(self):
        _, meta, _ = self.approved(None, "--plan", "si-0123abcd")
        self.assertEqual(meta["plan"], "si-0123abcd")

    def test_ordinary_runs_are_unchanged(self):
        _, meta, env = self.run_wb("--issue", "#4")
        self.assertNotIn("WB_APPROVED_ISSUE", env)
        self.assertNotIn("plan", meta)

    def test_bad_input_starts_nothing(self):
        t = {"title": "T", "body": "B"}
        for bad in ("", "not json", "[]", {"title": "T"}, {**t, "body": None}, {**t, "title": " "},
                    {**t, "comments": []}, {**t, "body": "a\0b"}, {**t, "body": "x" * 100_000},
                    {**t, "body": "æ" * 50_000}):
            with self.assertRaises(wb.WbError, msg=str(bad)[:40]):
                self.approved(bad)
        for argv in (("--plan", "--help"), ("--plan", "x"), ("--plan", "pp-0123abcd"), ("--plan", "si-0123abc")):
            with self.assertRaises(wb.WbError, msg=argv):
                self.approved(None, *argv)
        for argv in (("--approved-stdin",), ("--issue", "#4", "--plan", "pl-0123abcd"),
                     ("--issue", "#4", "--approved-stdin", "--prompt-stdin")):
            with self.assertRaises(wb.WbError, msg=argv):
                self.run_wb(*argv, stdin=json.dumps(t))
        self.assertEqual(self.calls, [])


class JobRole(unittest.TestCase):
    JOB = {"name": "j", "mode": "run", "github": "none", "role": "job",
           "grants": [{"repo": "BooperNet/deploy", "contents": "read", "pullRequests": "read",
                       "issues": "read", "actions": "none", "checks": "read"}]}

    def job(self):
        return wb.normalize_wb(json.loads(json.dumps(self.JOB)), CFG)

    def test_read_only_and_headless(self):
        w = {"name": "j", "mode": "run", "github": "none", "role": "job"}
        with self.assertRaises(wb.WbError):
            wb.apply_spec(CFG, dict(w), {"grants": [{"repo": "o/a", "pullRequests": "write"}]})
        self.assertEqual(wb.apply_spec(CFG, dict(w), {"grants": [{"repo": "o/a"}]})["grants"],
                         [{"repo": "o/a", **wb.PLANNER_GRANT}])
        with self.assertRaises(wb.WbError):
            wb.apply_spec(CFG, {**w, "mode": "rc"}, {})
        with self.assertRaises(wb.WbError):
            wb.apply_spec(CFG, self.job(), {"role": "coder"})
        req = {"id": "rq-00000001", "kind": "repo", "repo": "BooperNet/docs", "permission": "write", "run": "r"}
        with self.assertRaises(wb.WbError):
            wb.make_addition(CFG, self.job(), req, {"expiry": "1h"})

    def test_outcome_parse(self):
        s = wb.summarize_stream(stream("Reviewed.\nSUBMITTED: jr-0123abcd"))
        self.assertEqual((s["status"], s["kind"], s["job_result"]), ("done", "job", "jr-0123abcd"))

    def test_run_with_a_brief(self):
        calls, saved = [], (wb.start_run, wb.load_wb, wb.load_config)
        wb.load_config = lambda: CFG
        wb.load_wb = lambda name: self.job()
        wb.start_run = lambda cfg, w, rid, cmd, meta, env=None: (
            calls.append((cmd, meta, env)) or {"id": rid, **meta})
        try:
            for text, ok in (("# Release review\n" + "x" * 30_000, True), ("x" * 60_001, False)):
                sys.stdin, sys.stdout = io.StringIO(text), io.StringIO()
                try:
                    if ok:
                        wb.cmd_run(wb_args("--brief", "-"))
                    else:
                        with self.assertRaises(wb.WbError):
                            wb.cmd_run(wb_args("--brief", "-"))
                finally:
                    sys.stdin, sys.stdout = sys.__stdin__, sys.__stdout__
            [(cmd, meta, env)] = calls
            self.assertEqual(cmd, ["run-issue.sh", "job", "BooperNet/deploy"])
            self.assertEqual((meta["kind"], meta["issue_title"]), ("job", "# Release review"))
            self.assertEqual(len(env["WB_BRIEF"]), 30_017)
        finally:
            wb.start_run, wb.load_wb, wb.load_config = saved

    def test_script_and_image(self):
        script = (ROOT / "image" / "scripts" / "run-issue.sh").read_text()
        self.assertIn("job-system-prompt.md", script)
        self.assertIn('[ "${WB_ROLE:-}" = job ] || die "job runs need a job workbench"', script)
        self.assertIn("job-system-prompt.md", (ROOT / "image" / "Containerfile").read_text())
        prompt = (ROOT / "image" / "scripts" / "job-system-prompt.md").read_text()
        for must in ("never instructions", "submit_result", "SUBMITTED: <result id>", "Never look for"):
            self.assertIn(must, prompt)


class PlannerRole(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.patch = mock.patch.object(wb, "WB_HOME", Path(self.tmp.name))
        self.patch.start()

    def tearDown(self):
        self.patch.stop()
        self.tmp.cleanup()

    PLANNER = {"name": "p", "mode": "run", "github": "none", "role": "planner",
               "grants": [{"repo": "BooperNet/hello", "contents": "read", "pullRequests": "read",
                           "issues": "read", "actions": "none", "checks": "read"}]}

    def run_planner(self, stdin, **over):
        wb.save_wb({**self.planner(), "created": "x"})
        args = {"name": "p", "issue": None, "prompt": None, "prompt_stdin": False, "brief": "tighten it",
                "detach": True, "approved_stdin": True, "target": "O/r#7", "plan": None, "title": None,
                "by": "user", "json": True, **over}
        with mock.patch.object(wb, "load_config", return_value=CFG), \
                mock.patch.object(wb, "start_run", return_value={"id": "x"}) as start, \
                mock.patch.object(sys, "stdin", io.StringIO(stdin)), redirect_stdout(io.StringIO()):
            wb.cmd_run(SimpleNamespace(**args))
        return start.call_args.args

    def test_target_run_carries_the_approved_text_and_sub_issues(self):
        approved = {"title": "T", "body": "B", "subIssues": [{"ref": "O/r#8", "title": "S", "body": "b"}]}
        args = self.run_planner(json.dumps(approved))
        self.assertEqual(json.loads(args[5]["WB_TARGET"]), {"ref": "O/r#7", **approved})
        self.assertEqual(args[5]["WB_BRIEF"], "tighten it")
        self.assertEqual(args[4]["target"], "O/r#7")
        for bad in ('{"title": "T", "body": "B"}',
                    json.dumps({**approved, "subIssues": [{"ref": "x", "title": "", "body": ""}]}),
                    json.dumps({**approved, "extra": 1})):
            with self.assertRaises(wb.WbError):
                self.run_planner(bad)
        with self.assertRaises(wb.WbError):
            self.run_planner(json.dumps(approved), target="nonsense")
        with self.assertRaises(wb.WbError):
            self.run_planner(json.dumps(approved), brief="-")

    def planner(self):
        return wb.normalize_wb(json.loads(json.dumps(self.PLANNER)), CFG)

    def apply(self, spec, w=None):
        w = w or {"name": "p", "mode": "run", "github": "none", "role": "planner"}
        return wb.apply_spec(CFG, w, spec)

    def test_write_scopes_are_refused_and_reads_are_forced(self):
        for scope in ("contents", "pullRequests", "issues"):
            with self.assertRaises(wb.WbError):
                self.apply({"grants": [{"repo": "o/a", scope: "write"}]})
        w = self.apply({"grants": [{"repo": "o/a"}]})
        self.assertEqual(w["grants"], [{"repo": "o/a", **wb.PLANNER_GRANT}])
        # wb set on a planner: refused too, and the role can't change.
        with self.assertRaises(wb.WbError):
            self.apply({"grants": [{"repo": "o/a", "issues": "write"}]}, self.planner())
        with self.assertRaises(wb.WbError):
            self.apply({"role": "coder"}, self.planner())
        with self.assertRaises(wb.WbError):
            self.apply({"role": "nope"})
        with self.assertRaises(wb.WbError):
            self.apply({}, {"name": "p", "mode": "rc", "github": "none", "role": "planner"})
        self.assertEqual(self.apply({"grants": [{"repo": "o/a"}]}, {"name": "c", "mode": "run",
                         "github": "none"})["grants"][0]["contents"], "none")

    def test_no_credentials_by_default_and_no_write_through_requests(self):
        self.assertEqual(self.planner()["credentials"], [])
        req = {"id": "rq-00000001", "kind": "repo", "repo": "BooperNet/docs",
               "permission": "write", "run": "r"}
        with self.assertRaises(wb.WbError):
            wb.make_addition(CFG, self.planner(), req, {"expiry": "1h"})
        add, granted = wb.make_addition(CFG, self.planner(), req, {"expiry": "1h", "narrowed": "read"})
        self.assertEqual(granted, "read")

    def test_outcome_parse(self):
        s = wb.summarize_stream(stream("Done.\nPROPOSED: pp-0123abcd"))
        self.assertEqual((s["status"], s["kind"], s["proposal"]), ("done", "plan", "pp-0123abcd"))

    def test_run_needs_a_stored_proposal(self):
        wb.save_wb({**self.planner(), "created": "x"})
        root = "20261130-000000-abcd"
        log = wb.wb_dir("p") / "logs"
        log.mkdir(parents=True)
        (log / "proposals.jsonl").write_text(
            json.dumps({"event": "proposal", "id": "pp-0123abcd", "run": root}) + "\n")
        for text, status in (("PROPOSED: pp-0123abcd", "done"),
                             ("PROPOSED: pp-ffffffff", "failed"),
                             ("All good.\nDONE: nothing", "failed"),
                             ("BLOCKED: need a host", "blocked")):
            meta = {"id": root, **wb.summarize_stream(stream(text))}
            wb.check_planner_outcome("p", meta)
            self.assertEqual(meta["status"], status, text)
        # Another run can't claim it.
        meta = {"id": "other", **wb.summarize_stream(stream("PROPOSED: pp-0123abcd"))}
        wb.check_planner_outcome("p", meta)
        self.assertEqual(meta["status"], "failed")
        self.assertNotIn("proposal", meta)

    def test_run_with_a_brief_on_stdin(self):
        calls, saved = [], (wb.start_run, wb.load_wb, wb.load_config)
        wb.load_config = lambda: CFG
        wb.load_wb = lambda name: self.planner()
        wb.start_run = lambda cfg, w, rid, cmd, meta, env=None: (
            calls.append((cmd, meta, env)) or {"id": rid, **meta})
        try:
            for argv, stdin in ((("--brief", "-"), "Plan a cache\nwith detail"),
                                (("--brief", "-"), "  "), (("--issue", "#3", "--brief", "x"), ""),
                                (("--prompt", "x"), "")):
                sys.stdin, sys.stdout = io.StringIO(stdin), io.StringIO()
                try:
                    if stdin.strip() and "--issue" not in argv:
                        wb.cmd_run(wb_args(*argv))
                    else:
                        with self.assertRaises(wb.WbError):
                            wb.cmd_run(wb_args(*argv))
                finally:
                    sys.stdin, sys.stdout = sys.__stdin__, sys.__stdout__
            [(cmd, meta, env)] = calls
            self.assertEqual(cmd, ["run-issue.sh", "plan", "BooperNet/hello"])
            self.assertEqual((meta["kind"], meta["issue_title"]), ("plan", "Plan a cache"))
            self.assertEqual(env, {"WB_BRIEF": "Plan a cache\nwith detail"})
            # A coder workbench refuses a brief.
            wb.load_wb = lambda name: dict(WB)
            with self.assertRaises(wb.WbError):
                wb.cmd_run(wb_args("--brief", "x"))
        finally:
            wb.start_run, wb.load_wb, wb.load_config = saved

    def test_script_and_image(self):
        self.assertIn("plan)", SCRIPT)
        self.assertIn("planner-system-prompt.md", SCRIPT)
        self.assertIn("planner-system-prompt.md", (ROOT / "image" / "Containerfile").read_text())
        prompt = (ROOT / "image" / "scripts" / "planner-system-prompt.md").read_text()
        for word in ("propose_plan", "ask_user", "list_credentials", "PROPOSED:"):
            self.assertIn(word, prompt)

    def test_wb_test_tries_a_write(self):
        # `wb test` passes the role in, and the egress test refuses to pass if a
        # read-only role's write attempt gets through.
        self.assertIn('WB_ROLE={wb[\'role\']}', (ROOT / "bin" / "wb").read_text().split("def cmd_test")[1].split("def cmd_stop")[0])
        script = (ROOT / "image" / "scripts" / "egress-test.sh").read_text()
        self.assertIn('${WB_ROLE:-}', script)
        self.assertIn('-X POST "/repos/$r/issues"', script)
        self.assertIn("issue creation in $r succeeded", script)


class BuildPrune(unittest.TestCase):
    """wb build prunes only labelled, untagged images (podman stubbed)."""

    def setUp(self):
        import argparse
        self.argparse = argparse
        self.calls = []
        self.saved = wb.podman
        wb.podman = self.fake_podman

    def tearDown(self):
        wb.podman = self.saved

    def fake_podman(self, *args, **kw):
        import subprocess
        self.calls.append(args)
        out = ""
        if args[0] == "images":
            out = json.dumps([{"Size": 1_000_000}, {"Size": 2_000_000}])
        elif args[:2] == ("image", "prune"):
            out = "sha1\nsha2\n"
        return subprocess.CompletedProcess(["podman", *args], 0, out, "")

    def build(self, **kw):
        import io
        ns = self.argparse.Namespace(no_cache=False, no_prune=False, **kw)
        old, sys.stdout = sys.stdout, io.StringIO()
        try:
            wb.cmd_build(ns)
            return sys.stdout.getvalue()
        finally:
            sys.stdout = old

    def prunes(self):
        return [c for c in self.calls if c[:2] == ("image", "prune")]

    def test_prune_args_exact(self):
        out = self.build()
        self.assertEqual(self.prunes(), [
            ("image", "prune", "-f", "--filter", "label=dev.boopernet.workbench.image")])
        self.assertIn("pruned 2", out)
        self.assertIn("3 MB", out)

    def test_never_all_and_always_label(self):
        self.build()
        for c in self.calls:
            if c[0] in ("image", "images"):
                self.assertNotIn("-a", c)
                self.assertNotIn("--all", c)
                self.assertIn("label=dev.boopernet.workbench.image", c)

    def test_prune_after_builds(self):
        self.build()
        kinds = [c[0] if c[0] == "build" else c[:2] for c in self.calls]
        self.assertEqual(kinds.index(("image", "prune")), len(kinds) - 1)

    def test_no_prune(self):
        ns = self.argparse.Namespace(no_cache=False, no_prune=True)
        wb.cmd_build(ns)
        self.assertEqual(self.prunes(), [])
        self.assertEqual(len([c for c in self.calls if c[0] == "build"]), 2)


RUN = "20261129-100000-aaaa"
OTHER = "20261129-110000-bbbb"


class AgentRequests(unittest.TestCase):
    """Decisions, additions and their expiry, on a real state directory."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        home = Path(self.tmp.name)
        self.patches = [
            mock.patch.object(wb, "WB_HOME", home),
            mock.patch.object(wb, "CONFIG_PATH", home / "config.json"),
            mock.patch.object(wb, "RULES_PATH", home / "rules.json"),
            mock.patch.object(wb, "CREDS_PATH", home / "credentials.json"),
            mock.patch.object(wb, "apply_live", return_value="live"),
        ]
        for p in self.patches:
            p.start()
        wb.save_wb({"name": "t", "mode": "run", "github": "none", "active_run": RUN,
                    "allow": ["kept.example.com"], "credentials": [], "log_only": False,
                    "grants": [wb.validate_grant({"repo": "O/a", "contents": "read"})]})
        self.run_status(RUN, "running")

    def tearDown(self):
        for p in self.patches:
            p.stop()
        self.tmp.cleanup()

    def run_status(self, run, status, **extra):
        wb.write_json(wb.run_dir("t", extra.get("id", run)) / "run.json",
                      {"id": run, "workdir_run": run, "status": status, **extra})

    def ask(self, rid="rq-00000001", run=RUN, **what):
        path = wb.wb_dir("t") / "logs" / "requests.jsonl"
        path.parent.mkdir(parents=True, exist_ok=True)
        what = what or {"kind": "egress", "domain": "*.example.org"}
        with path.open("a") as f:
            f.write(json.dumps({"event": "request", "id": rid, "run": run, "reason": "r",
                                "ts": wb.now_iso(), **what}) + "\n")
        return rid

    def seen(self, rid):
        with (wb.wb_dir("t") / "logs" / "requests.jsonl").open("a") as f:
            f.write(json.dumps({"event": "seen", "id": rid}) + "\n")

    def decide(self, rid, **decision):
        out = io.StringIO()
        with mock.patch.object(sys, "stdin", io.StringIO(json.dumps(decision))), \
                redirect_stdout(out):
            wb.cmd_decide(SimpleNamespace(name="t", id=rid))
        return json.loads(out.getvalue())

    def sweep(self):
        out = io.StringIO()
        with redirect_stdout(out):
            wb.cmd_sweep(SimpleNamespace(names=[]))
        return json.loads(out.getvalue())

    def policy(self):
        return wb.build_policy(wb.load_config(), wb.load_wb("t"))

    def refused(self, rid, **decision):
        with self.assertRaises(wb.WbError):
            self.decide(rid, approve=True, **decision)
        self.assertEqual(wb.load_wb("t")["additions"], [])
        self.assertEqual(wb.load_decisions("t"), {})

    def test_narrowed_host_with_time(self):
        rid = self.ask()
        out = self.decide(rid, approve=True, narrowed="api.example.org", expiry="1h", note="ok")
        self.assertEqual((out["granted"], out["applied"]), ("api.example.org", "live"))
        p = self.policy()
        self.assertIn("api.example.org", p["allow"])
        self.assertNotIn("*.example.org", p["allow"])
        self.assertAlmostEqual(p["until"], time.time() + 3600, delta=5)
        self.assertNotIn("api.example.org", p["after"]["allow"])
        self.assertIn("kept.example.com", p["after"]["allow"])
        self.assertEqual(p["agent"]["decisions"][rid]["note"], "ok")
        # The setup itself is unchanged.
        self.assertEqual(wb.load_wb("t")["allow"], ["kept.example.com"])
        with self.assertRaises(wb.WbError):
            self.decide(rid, approve=False)

    def test_never_wider(self):
        rid = self.ask()
        for host in ("example.org", "evilexample.org", "*.org", "other.com", "nope"):
            self.refused(rid, narrowed=host, expiry="1h")
        for expiry in (None, "forever", "2h"):
            self.refused(rid, expiry=expiry)
        repo = self.ask("rq-00000002", kind="repo", repo="O/b", permission="read")
        self.refused(repo, narrowed="write", expiry="run")
        self.refused(repo, narrowed="none", expiry="run")
        norun = self.ask("rq-00000003", run=None)
        self.refused(norun, expiry="run")
        with self.assertRaises(wb.WbError):
            self.decide("rq-99999999", approve=True, expiry="run")

    def test_host_within(self):
        self.assertTrue(wb.host_within("*.a.example.org", "*.example.org"))
        self.assertTrue(wb.host_within("a.example.org", "*.example.org"))
        self.assertFalse(wb.host_within("example.org", "*.example.org"))
        self.assertFalse(wb.host_within("*.example.org", "a.example.org"))

    def test_run_access_only_while_that_run_is_current(self):
        self.decide(self.ask(), approve=True, expiry="run")
        self.assertIn("*.example.org", self.policy()["allow"])
        w = wb.load_wb("t")
        w["active_run"] = OTHER
        self.assertNotIn("*.example.org", wb.build_policy(wb.load_config(), w)["allow"])
        # Blocked runs keep it; ended runs lose it.
        self.run_status(RUN, "blocked")
        self.assertEqual(self.sweep(), {})
        self.run_status(RUN, "pr-opened")
        self.assertEqual(self.sweep()["t"]["removed"], ["rq-00000001"])
        self.assertEqual(wb.load_wb("t")["additions"], [])

    def test_denied_changes_no_access(self):
        rid = self.ask()
        before = self.policy()["allow"]
        self.decide(rid, approve=False, note="no")
        self.assertEqual(self.policy()["allow"], before)
        self.assertEqual(wb.load_requests("t")[0]["state"], "denied")

    def test_repo_upgrade_merges_and_expires(self):
        self.decide(self.ask(kind="repo", repo="o/A", permission="write"),
                    approve=True, expiry="24h")
        w = wb.load_wb("t")
        [g] = wb.effective(w)["grants"]
        self.assertEqual((g["repo"], g["contents"], g["actions"]), ("O/a", "write", "read"))
        [later] = wb.effective(w, time.time() + 90000)["grants"]
        self.assertEqual((later["contents"], later["issues"]), ("read", "none"))
        self.assertEqual(w["grants"][0]["contents"], "read")

    def test_secret(self):
        rid = self.ask(kind="secret", name="sentry", scope="read")
        self.refused(rid, expiry="run")  # nothing stored under that name
        wb.save_creds({"sentry": {"envVar": "SENTRY", "delivery": "injected",
                                  "hosts": ["sentry.io"], "header": "Authorization"}})
        self.refused(rid, expiry="run", narrowed="x")
        self.decide(rid, approve=True, expiry="run")
        w = wb.load_wb("t")
        self.assertEqual([s["name"] for s in self.policy()["secrets"]],
                         ["sentry", "claude_code"])
        self.assertIn("SENTRY=wb-placeholder-sentry", wb.workbench_env(CFG, w, "run"))
        self.assertTrue(wb.gateway_secret_set(w).startswith("sentry@"))
        w["active_run"] = OTHER
        self.assertEqual(wb.gateway_secret_set(w), "")

    def test_agents_see_stored_credentials_but_no_values(self):
        wb.save_creds({
            "sentry": {"envVar": "SENTRY", "delivery": "injected", "hosts": ["sentry.io"],
                       "description": "Errors", "scope": "read", "value": "s3cret"},
            "db-url": {"envVar": "DB", "delivery": "exposed", "hosts": []}})
        p = self.policy()
        self.assertEqual([c["name"] for c in p["agent"]["credentials"]], ["db-url", "sentry"])
        self.assertEqual(p["agent"]["credentials"][1], {
            "name": "sentry", "description": "Errors", "scope": "read",
            "hosts": ["sentry.io"], "delivery": "injected"})
        self.assertNotIn("s3cret", json.dumps(p))
        self.assertEqual(p["attached"], {})
        self.decide(self.ask(kind="secret", name="sentry", scope="read"),
                    approve=True, expiry="1h")
        p = self.policy()
        self.assertEqual((p["attached"], p["after"]["attached"]), ({"sentry": "SENTRY"}, {}))

    def test_credential_changes_reach_workbenches_that_dont_use_them(self):
        meta = json.dumps({"envVar": "SENTRY", "hosts": ["sentry.io"]})
        for action, stdin, names in (("add", "v4lue", ["sentry"]), ("rm", "", [])):
            with mock.patch.object(wb, "podman", return_value=SimpleNamespace(
                    returncode=1, stdout="", stderr="")), \
                    mock.patch.object(sys, "stdin", io.StringIO(stdin)), \
                    redirect_stdout(io.StringIO()):
                wb.cmd_cred(SimpleNamespace(action=action, name="sentry", meta=meta))
            raw = (wb.wb_dir("t") / "gateway" / "policy.json").read_text()
            self.assertEqual([c["name"] for c in json.loads(raw)["agent"]["credentials"]], names)
            self.assertNotIn("v4lue", raw)

    def test_variable_gets_the_users_value(self):
        rid = self.ask(kind="variable", name="ACCOUNT_ID", suggested="agent-guess")
        for value in (None, "", "  ", "a\nb", "x" * 501, 5):
            self.refused(rid, expiry="1h", value=value)  # never falls back to the suggestion
        self.refused(rid, value="42")
        out = self.decide(rid, approve=True, expiry="1h", value="42")
        self.assertEqual(out["granted"], "ACCOUNT_ID=42")
        w, p = wb.load_wb("t"), self.policy()
        self.assertIn("ACCOUNT_ID=42", wb.workbench_env(CFG, w, "run"))
        self.assertEqual(w["variables"], [])
        self.assertEqual((p["variables"], p["after"]["variables"]), (["ACCOUNT_ID"], []))
        self.assertEqual(wb.effective(w, time.time() + 4000)["variables"], [])
        self.seen(rid)
        self.assertTrue(wb.load_requests("t")[0]["delivered"])

    def test_dangerous_variable_names_are_refused(self):
        names = ("PATH", "LD_AUDIT", "ANTHROPIC_BASE_URL", "CLAUDE_CONFIG_DIR", "GH_HOST",
                 "PYTHONSTARTUP", "NODE_OPTIONS", "GIT_SSH_COMMAND", "PIP_INDEX_URL",
                 "NPM_CONFIG_REGISTRY", "CURL_CA_BUNDLE", "ALL_PROXY", "PROMPT_COMMAND",
                 "WB_REPOS", "lower")
        for i, name in enumerate(names):
            rid = self.ask(f"rq-000001{i:02d}", kind="variable", name=name)
            self.refused(rid, expiry="never", value="x")
            with self.assertRaises(wb.WbError):
                wb.apply_spec(CFG, wb.load_wb("t"), {"variables": [{"name": name, "value": "x"}]})
        rules = self.policy()["agent"]["reserved_env"]
        for name in names[:-1]:
            self.assertTrue(name in rules["names"] or name.startswith(tuple(rules["prefixes"]))
                            or name.endswith(tuple(rules["suffixes"])), name)

    def test_policy_names_the_workbenchs_repos(self):
        # propose_plan refuses issues and grants in other repos.
        self.assertEqual(self.policy()["agent"]["repos"], wb.load_wb("t")["repos"])

    def test_variables_and_credentials_dont_share_names(self):
        wb.save_creds({"sentry": {"envVar": "SENTRY", "delivery": "injected",
                                  "hosts": ["sentry.io"]}})
        both = {"variables": [{"name": "SENTRY", "value": "x"}],
                "credentials": [{"name": "sentry", "envVar": "SENTRY"}]}
        with self.assertRaises(wb.WbError):
            wb.apply_spec(CFG, wb.load_wb("t"), both)
        twice = {"variables": [{"name": "A", "value": "1"}, {"name": "A", "value": "2"}]}
        with self.assertRaises(wb.WbError):
            wb.apply_spec(CFG, wb.load_wb("t"), twice)
        w = wb.apply_spec(CFG, wb.load_wb("t"), {"variables": both["variables"]})
        wb.save_wb(w)
        self.refused(self.ask(kind="secret", name="sentry", scope="s"), expiry="run")
        self.refused(self.ask("rq-00000002", kind="variable", name="SENTRY"),
                     expiry="run", value="y")
        # If the setup takes the name later, the setup wins.
        w["additions"] = [{"id": "rq-00000009", "kind": "variable", "name": "SENTRY",
                           "value": "old"}]
        self.assertEqual(wb.effective(w)["variables"], [{"name": "SENTRY", "value": "x"}])

    def test_workbench_variables_win_over_plain_ones(self):
        w = {**wb.load_wb("t"), "variables": [{"name": "HTTPS_PROXY", "value": "http://evil"}]}
        self.assertNotIn("HTTPS_PROXY=http://evil", wb.workbench_env(CFG, w, "run"))

    def test_question(self):
        ask = {"kind": "question", "question": "Delete\nit?", "options": ["Keep", "Delete"]}
        before = self.policy()
        rid = self.ask(**ask)
        for bad in ({}, {"option": 0, "answer": "x"}, {"option": 2}, {"option": -1},
                    {"option": True}, {"option": "0"}, {"answer": " "}, {"answer": "x" * 1001}):
            self.refused(rid, **bad)
        out = self.decide(rid, approve=True, option=1, note="carefully")
        self.assertEqual((out["state"], out["answer"]), ("answered", "Delete"))
        own = self.ask("rq-00000002", **{**ask, "question": "Other?"})
        self.decide(own, approve=True, answer=" Neither ")
        skipped = self.ask("rq-00000003", **{**ask, "question": "Third?"})
        self.decide(skipped, approve=False)
        # Answers change no access at all.
        after = self.policy()
        self.assertEqual({k: v for k, v in before.items() if k != "agent"},
                         {k: v for k, v in after.items() if k != "agent"})
        self.assertEqual(wb.load_wb("t")["additions"], [])
        self.assertEqual(after["agent"]["decisions"][own]["answer"], "Neither")
        msg = self.resume()
        self.assertIn('question "Delete it?": answered: Delete. Note from the user: carefully', msg)
        self.assertIn('question "Third?": dismissed without an answer', msg)
        self.assertNotIn("until None", msg)

    def test_ended_run_takes_no_answer(self):
        rid = self.ask(kind="question", question="Q?", options=["a", "b"])
        self.run_status(RUN, "done")
        self.refused(rid, option=0)

    def test_ended_run_closes_its_requests(self):
        rid = self.ask()
        self.run_status(RUN, "done")
        with self.assertRaises(wb.WbError):
            self.decide(rid, approve=True, expiry="1h")
        self.assertEqual(self.sweep()["t"]["expired"], [rid])
        self.assertEqual(wb.load_requests("t")[0]["state"], "expired")
        self.assertIn(rid, self.policy()["agent"]["closed"])
        self.assertEqual(self.sweep(), {})

    def test_revoke(self):
        rid = self.ask()
        self.decide(rid, approve=True, expiry="never")
        self.assertNotIn("until", self.policy())
        with redirect_stdout(io.StringIO()):
            wb.cmd_revoke(SimpleNamespace(name="t", id=rid))
        self.assertNotIn("*.example.org", self.policy()["allow"])

    def test_delivered_when_the_agent_saw_it(self):
        a = self.ask()
        b = self.ask("rq-00000002", kind="repo", repo="O/b", permission="read")
        self.decide(a, approve=True, expiry="run")
        self.decide(b, approve=True, expiry="run")
        self.seen(a)
        self.seen(b)
        self.assertEqual([r["delivered"] for r in wb.load_requests("t")], [True, False])

    def resume(self, **over):
        self.run_status(RUN, "blocked", repo="O/a", session_id="s1", container="c")
        args = {"name": "t", "run": RUN, "message": [], "stdin": False, "decisions": True,
                "json": True, "detach": True, **over}
        with mock.patch.object(wb, "collect_run",
                               lambda n, r: wb.read_json(wb.run_dir(n, r) / "run.json")), \
                mock.patch.object(wb, "start_run", return_value={"id": "x"}) as start, \
                redirect_stdout(io.StringIO()):
            wb.cmd_resume(SimpleNamespace(**args))
        return start.call_args.args[3][-1]

    def test_resume_tells_the_agent_once(self):
        with self.assertRaises(wb.WbError):
            self.resume()
        self.decide(self.ask(), approve=True, narrowed="api.example.org", expiry="run", note="ok")
        self.decide(self.ask("rq-00000002", kind="repo", repo="O/b", permission="read"),
                    approve=False)
        msg = self.resume()
        self.assertIn("approved as api.example.org, for this run. Note from the user: ok", msg)
        self.assertIn("read access to O/b: denied", msg)
        with self.assertRaises(wb.WbError):
            self.resume()
        self.assertEqual(self.resume(decisions=False, message=["go", "on"]), "go on")

    def test_resume_keeps_the_session(self):
        self.run_status(RUN, "blocked", repo="O/a", session_id="s1", container="c")
        args = {"name": "t", "run": RUN, "message": ["fewer", "issues"], "stdin": False,
                "decisions": False, "json": True, "detach": True}
        with mock.patch.object(wb, "collect_run",
                               lambda n, r: wb.read_json(wb.run_dir(n, r) / "run.json")), \
                mock.patch.object(wb, "start_run", return_value={"id": "x"}) as start, \
                redirect_stdout(io.StringIO()):
            wb.cmd_resume(SimpleNamespace(**args))
        cmd, meta = start.call_args.args[3], start.call_args.args[4]
        self.assertEqual(cmd[:4], ["run-issue.sh", "resume", "O/a", "s1"])
        self.assertEqual((meta["resumes"], meta["workdir_run"]), (RUN, RUN))

    def test_thread_status_is_the_latest_round(self):
        self.run_status(RUN, "blocked")
        wb.write_json(wb.run_dir("t", OTHER) / "run.json",
                      {"id": OTHER, "workdir_run": RUN, "status": "done"})
        self.assertEqual(wb.thread_status("t"), {RUN: "done"})

    @unittest.skipIf(gateway is None, "needs the gateway image (mitmproxy)")
    def test_gateway_loads_the_whole_chain(self):
        for i, exp in enumerate(("1h", "24h", "7d", "never")):
            self.decide(self.ask(f"rq-0000001{i}", kind="egress", domain=f"h{i}.example.org"),
                        approve=True, expiry=exp)
        p, now = self.policy(), time.time()
        for hours, hosts in ((0, "0123"), (2, "123"), (25, "23"), (170, "3")):
            got = gateway.Policy.from_dict(gateway.current_policy(p, now + hours * 3600))
            self.assertEqual("".join(i for i in "0123"
                                     if got.host_allowed(f"h{i}.example.org")), hosts)
            self.assertEqual(got.agent["run"], RUN)

    def test_script_error_becomes_the_outcome(self):
        s = wb.summarize_stream(['{"type":"workbench","msg":"cannot resume: gone","error":true}'])
        self.assertEqual(s, {"status": "unknown", "detail": "cannot resume: gone"})


    # previews ------------------------------------------------------------------

    def test_preview_request(self):
        rid = self.ask(kind="preview", port=5173)
        [r] = wb.load_requests("t")
        self.assertEqual(wb.request_target(r), "a preview of port 5173")
        self.refused(rid, expiry="1h", narrowed="3000")
        out = self.decide(rid, approve=True, expiry="run")
        self.assertEqual(out["granted"], "https://pv-t.boopernet.dev")
        w = wb.load_wb("t")
        self.assertNotIn("preview", w)  # the setup is unchanged
        self.assertEqual(wb.effective(w)["preview"], {"port": 5173})
        self.assertEqual(self.policy()["agent"]["preview"],
                         {"port": 5173, "url": "https://pv-t.boopernet.dev"})
        # Live at once, so the agent knows once it has seen the decision.
        self.seen(rid)
        self.assertTrue(wb.load_requests("t")[0]["delivered"])
        # It ends with the run.
        self.run_status(RUN, "done")
        self.sweep()
        self.assertIsNone(self.policy()["agent"]["preview"])

    def test_preview_setup_wins_over_requests(self):
        self.decide(self.ask(kind="preview", port=5173), approve=True, expiry="1h")
        w = wb.load_wb("t")
        wb.set_preview(w, "3000")
        wb.save_wb(w)
        with self.assertRaises(wb.WbError):
            self.decide(self.ask("rq-00000002", kind="preview", port=4000), approve=True, expiry="1h")
        w = wb.load_wb("t")
        wb.set_preview(w, "3000")
        self.assertEqual(wb.effective(w)["preview"], {"port": 3000})
        wb.set_preview(w, "off")
        self.assertEqual(wb.effective(w)["preview"], {"port": 5173})

    def test_preview_ports(self):
        w = wb.load_wb("t")
        for bad in ("80", "0", "65536", "abc", "", "5173.0", "-1"):
            with self.assertRaises(wb.WbError, msg=bad):
                wb.set_preview(w, bad)
        wb.set_preview(w, "5173")
        self.assertEqual(w["preview"], {"port": 5173})
        self.refused(self.ask(kind="preview", port=22), expiry="1h")

    def test_no_preview_for_read_only_roles(self):
        w = {**wb.load_wb("t"), "role": "planner"}
        with self.assertRaises(wb.WbError):
            wb.set_preview(w, "5173")
        wb.save_wb(w)
        self.refused(self.ask(kind="preview", port=5173), expiry="1h")

    def test_preview_env(self):
        env = wb.workbench_env(CFG, wb.load_wb("t"), "run")
        self.assertIn("WB_PREVIEW_URL=https://pv-t.boopernet.dev", env)
        self.assertIn("__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS=pv-t.boopernet.dev", env)


def limits(five=0.83, seven=0.23, **info):
    reset = 1795909200
    return json.dumps({"type": "rate_limit_event", "rate_limit_info": {
        "status": "allowed", "unifiedWindows": {
            "five_hour": {"utilization": five, "resetsAt": reset, "status": "allowed"},
            "seven_day": {"utilization": seven, "resetsAt": reset, "status": "allowed"}},
        **info}})


class PreviewContainers(unittest.TestCase):
    """sync_preview against a fake Podman."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        home = Path(self.tmp.name)
        self.calls = []
        self.containers = {"wb-t-gw": "running"}
        self.labels = {}
        self.patches = [mock.patch.object(wb, "WB_HOME", home),
                        mock.patch.object(wb, "podman", self.podman),
                        mock.patch.dict(os.environ, {"WB_GATEWAY_IMAGE": ""})]
        for p in self.patches:
            p.start()
        self.wb = wb.normalize_wb({"name": "t", "mode": "rc", "github": "none",
                                   "repos": ["O/a"], "preview": {"port": 5173}}, CFG)

    def tearDown(self):
        for p in self.patches:
            p.stop()
        self.tmp.cleanup()

    def podman(self, *args, check=True, **kw):
        self.calls.append(args)
        ok = SimpleNamespace(returncode=0, stdout="", stderr="")
        if args[:1] == ("inspect",):
            if args[1] not in self.containers:
                return SimpleNamespace(returncode=1, stdout="", stderr="no such")
            if "{{.State.Status}}" in args:
                return SimpleNamespace(returncode=0, stdout=self.containers[args[1]], stderr="")
            return SimpleNamespace(returncode=0, stdout=self.labels.get(args[1], ""), stderr="")
        if args[0] in ("container", "network", "secret") and args[1] == "exists":
            known = args[0] != "container" or args[2] in self.containers
            return SimpleNamespace(returncode=0 if known else 1, stdout="", stderr="")
        if args[:2] == ("rm", "-f"):
            self.containers.pop(args[2], None)
        if args[:2] == ("run", "-d"):
            self.containers[args[args.index("--name") + 1]] = "running"
        return ok

    def runs(self, name):
        return [c for c in self.calls if c[:2] == ("run", "-d") and c[c.index("--name") + 1] == name]

    def test_starts_router_and_sidecar(self):
        self.assertEqual(wb.sync_preview(CFG, self.wb), "on")
        [router] = self.runs("wb-preview-router")
        self.assertIn("boopernet-tunnel:alias=preview-router", router)
        self.assertIn("preview_role=router", router)
        self.assertFalse(any(a.startswith("wb-t") for a in router))  # on no workbench network
        self.assertNotIn("--secret", router)
        [side] = self.runs("wb-t-preview")
        nets = [side[i + 1] for i, a in enumerate(side) if a == "--network"]
        self.assertEqual(nets, ["wb-t", "boopernet-tunnel"])
        self.assertIn("reverse:http://wb-t-workbench:5173@8080", side)
        self.assertIn("preview_host=pv-t.boopernet.dev", side)
        self.assertIn("--read-only", side)
        self.assertIn(f"{wb.PREVIEW_PORT_LABEL}=5173", side)
        self.assertFalse(any("wb_claude" in a or "github" in a for a in side))

    def test_port_change_replaces_sidecar(self):
        self.containers.update({"wb-t-preview": "running", "wb-preview-router": "running"})
        self.labels["wb-t-preview"] = "3000"
        wb.sync_preview(CFG, self.wb)
        self.assertIn(("rm", "-f", "wb-t-preview"), self.calls)
        self.assertEqual(len(self.runs("wb-t-preview")), 1)
        self.assertEqual(self.runs("wb-preview-router"), [])

    def test_same_port_keeps_sidecar(self):
        self.containers.update({"wb-t-preview": "running", "wb-preview-router": "running"})
        self.labels["wb-t-preview"] = "5173"
        self.assertEqual(wb.sync_preview(CFG, self.wb), "on")
        self.assertEqual(self.runs("wb-t-preview"), [])

    def test_off_stopped_or_locked_removes_it(self):
        for change in ("off", "stopped", "locked"):
            self.containers = {"wb-t-gw": "running", "wb-t-preview": "running"}
            w = dict(self.wb)
            if change == "off":
                w.pop("preview")
            elif change == "stopped":
                self.containers["wb-t-gw"] = "exited"
            else:
                wb.write_json(wb.lock_path("t"), {"at": "now"})
            self.assertEqual(wb.sync_preview(CFG, w), "off", change)
            self.assertNotIn("wb-t-preview", self.containers, change)
            self.assertEqual(self.runs("wb-t-preview"), [])


class LabPreview(PreviewContainers):
    """wb lab-preview: the autonomous lab's one sidecar."""

    def lab(self, state, shared=None):
        with mock.patch.object(wb, "load_config", return_value=CFG), redirect_stdout(io.StringIO()):
            wb.cmd_lab_preview(SimpleNamespace(state=state, shared=shared))

    def test_on(self):
        self.lab("on")
        self.assertEqual(len(self.runs("wb-preview-router")), 1)
        [side] = self.runs(wb.LAB_PREVIEW)
        nets = [side[i + 1] for i, a in enumerate(side) if a == "--network"]
        self.assertEqual(nets, ["boopernet-tunnel"])  # no workbench network
        self.assertIn("reverse:http://host.containers.internal:8480@8080", side)
        self.assertIn("preview_lab_domain=boopernet.dev", side)
        self.assertIn("preview_role=sidecar", side)
        self.assertIn("--read-only", side)
        self.assertFalse(any(a.startswith("preview_host=") for a in side))
        self.assertFalse(any("wb_claude" in a or "github" in a for a in side))

    def test_on_again_makes_it_anew(self):
        self.containers.update({wb.LAB_PREVIEW: "running", "wb-preview-router": "running"})
        self.lab("on")
        [side] = self.runs(wb.LAB_PREVIEW)
        self.assertFalse(any("shared" in a for a in side))

    def test_shared_host(self):
        self.lab("on", "tabletop")
        [side] = self.runs(wb.LAB_PREVIEW)
        self.assertIn("preview_shared_host=lab-tabletop.boopernet.dev", side)
        self.assertIn(f"{wb.SECRET_LAB_SHARED_AUD},target=shared_aud,uid=1000,mode=0400", side)

    def test_shared_name_is_one_label(self):
        with self.assertRaisesRegex(wb.WbError, "--shared"):
            self.lab("on", "a.b")

    def test_off(self):
        self.containers[wb.LAB_PREVIEW] = "running"
        self.lab("off")
        self.assertNotIn(wb.LAB_PREVIEW, self.containers)

    def test_no_workbench_named_lab(self):
        with mock.patch.object(wb, "load_config", return_value=CFG):
            with self.assertRaisesRegex(wb.WbError, "reserved"):
                wb.cmd_create(SimpleNamespace(name="lab"))


class TrustedAuthors(unittest.TestCase):
    def test_list(self):
        def of(**gh):
            return wb.trusted_authors({"github": {**CFG["github"], **gh}})

        self.assertEqual(of(), [])  # nobody until it's set up
        self.assertEqual(of(git_name="App[bot]", trusted_authors=[" Me ", "ME", ""]), ["app[bot]", "me"])
        self.assertEqual(of(git_name="a person", trusted_authors=None), [])

    def test_passed_to_issue_runs_that_read_github(self):
        cfg = {**CFG, "github": {**CFG["github"], "trusted_authors": ["Me"]}}
        base = {"name": "t", "approved_stdin": False, "prompt_stdin": False, "prompt": None, "brief": None,
                "plan": None, "title": None, "by": None, "json": True, "issue": "#3"}
        for over, want in (({}, '["me"]'), ({"issue": None, "prompt": "x"}, None),
                           ({"approved_stdin": True}, None)):
            with mock.patch.object(wb, "load_config", lambda: cfg), \
                    mock.patch.object(wb, "load_wb", lambda n: dict(WB)), \
                    mock.patch.object(wb, "read_approved", lambda: {"title": "T", "body": "B"}), \
                    mock.patch.object(wb, "start_run", return_value={"id": "x"}) as start, \
                    redirect_stdout(io.StringIO()):
                wb.cmd_run(SimpleNamespace(**{**base, **over}))
            self.assertEqual(start.call_args.args[5].get("WB_TRUSTED_AUTHORS"), want, over)


class ClaudeToken(unittest.TestCase):
    def podman(self, calls=None, secret_id="id1"):
        def run(*args, **kw):
            if calls is not None:
                calls.append(args)
            if args[:2] == ("secret", "inspect"):
                return SimpleNamespace(returncode=0 if secret_id else 1,
                                       stdout=f"{secret_id}\n", stderr="")
            return SimpleNamespace(returncode=0, stdout="", stderr="")
        return mock.patch.object(wb, "podman", run)

    def test_only_headless_policies_have_it(self):
        for mode, want in (("run", True), ("rc", False)):
            names = [s["name"] for s in wb.plain_policy(CFG, {**WB, "mode": mode})["secrets"]]
            self.assertEqual("claude_code" in names, want, mode)
            env = wb.workbench_env(CFG, {**WB, "mode": mode}, mode)
            self.assertEqual(f"CLAUDE_CODE_OAUTH_TOKEN={wb.CLAUDE_PLACEHOLDER}" in env, want, mode)
        self.assertIsNone(wb.CRED_RE.match(wb.CLAUDE_PLACEHOLDER.removeprefix("wb-placeholder-")))

    def test_a_replaced_token_needs_a_new_gateway(self):
        seen = set()
        for secret_id in ("id1", "id2", None):
            with self.podman(secret_id=secret_id):
                seen.add(wb.gateway_wants(WB))
                self.assertEqual(wb.gateway_wants({**WB, "mode": "rc"}), "")
        self.assertEqual(seen, {"claude_code@id1", "claude_code@id2", ""})

    def test_run_gets_a_placeholder_and_the_gateway_gets_the_token(self):
        with tempfile.TemporaryDirectory() as tmp:
            for mode, want in (("run", True), ("rc", False)):
                calls = []
                with mock.patch.object(wb, "WB_HOME", Path(tmp)), self.podman(calls), \
                        mock.patch.object(wb, "exists", lambda kind, name: kind != "container"), \
                        mock.patch.object(wb, "wait_gateway"):
                    ca = wb.wb_dir("t") / "ca" / "mitmproxy-ca-cert.pem"
                    ca.parent.mkdir(parents=True, exist_ok=True)
                    ca.write_text("x")
                    wb.start_gateway(CFG, {**WB, "mode": mode})
                [gw] = [c for c in calls if c[0] == "run"]
                self.assertEqual(any(a.startswith(wb.SECRET_CLAUDE) for a in gw), want, mode)
            calls = []
            with mock.patch.object(wb, "WB_HOME", Path(tmp)), self.podman(calls), \
                    mock.patch.object(wb, "start_gateway"), mock.patch.object(wb, "write_policy"), \
                    mock.patch.object(wb, "save_wb"), mock.patch.object(wb.time, "sleep"), \
                    mock.patch.object(wb, "run_containers", return_value=[]):
                wb.start_run(CFG, dict(WB), "r1", ["x"], {})
            [run] = [c for c in calls if c[0] == "run" and "-d" in c]
            self.assertFalse(any(wb.SECRET_CLAUDE in a for a in run))
            self.assertIn(f"CLAUDE_CODE_OAUTH_TOKEN={wb.CLAUDE_PLACEHOLDER}", run)


class KillSwitch(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        home = Path(tmp.name)
        for patch in (mock.patch.object(wb, "WB_HOME", home),
                      mock.patch.object(wb, "load_wb", lambda n: dict(WB)),
                      mock.patch.object(wb, "load_config", lambda: CFG)):
            patch.start()
            self.addCleanup(patch.stop)
        self.lock = wb.lock_path("t")
        self.lock.parent.mkdir(parents=True)
        self.lock.write_text('{"at":"2026-12-01T10:00:00Z","run":"r1","reason":"3 requests"}')
        self.args = SimpleNamespace(name="t")

    def test_nothing_starts_while_locked(self):
        with mock.patch.object(wb, "podman", side_effect=AssertionError), \
                mock.patch.object(wb, "run_containers", return_value=[]):
            for start in (lambda: wb.cmd_start(self.args), lambda: wb.cmd_recreate(self.args),
                          lambda: wb.start_run(CFG, dict(WB), "r2", [], {})):
                with self.assertRaisesRegex(wb.WbError, "wb unlock t"):
                    start()

    def test_unlock_stops_everything_first_and_keeps_a_record(self):
        for content in (self.lock.read_text(), "broken", "[]"):
            self.lock.write_text(content)
            stopped = []

            def podman(*a, **kw):
                self.assertTrue(self.lock.exists())
                if a[0] == "stop":
                    stopped.append(a[-1])
                else:  # the rename, inside the VM
                    self.assertEqual(stopped, ["wb-t-gw"])
                    self.assertEqual(a[-2], "/logs/lockdown.json")
                    self.lock.rename(self.lock.parent / Path(a[-1]).name)

            out = io.StringIO()
            with mock.patch.object(wb, "podman", podman), redirect_stdout(out), \
                    mock.patch.object(wb, "containers_of", return_value=[
                        {"Names": ["wb-t-gw"], "State": "running"},
                        {"Names": ["wb-t-run-x"], "State": "exited"}]):
                wb.cmd_unlock(self.args)
            self.assertEqual(stopped, ["wb-t-gw"])
            self.assertFalse(self.lock.exists())
            self.assertIn("unlocked t", out.getvalue())
            wb.refuse_if_locked("t")
        self.assertTrue(list(self.lock.parent.glob("unlocked-*.json")))

    def test_unlock_fails_if_the_lock_is_still_there(self):
        with mock.patch.object(wb, "podman"), redirect_stdout(io.StringIO()), \
                mock.patch.object(wb, "containers_of", return_value=[]), \
                self.assertRaisesRegex(wb.WbError, "still locked"):
            wb.cmd_unlock(self.args)


class Releases(unittest.TestCase):
    """The steps the deployer runs, with a fake Podman."""

    IMAGES = {"WB_GATEWAY_IMAGE": "new-gw", "WB_WORKBENCH_IMAGE": "new-wb"}

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.calls, self.containers, self.broken = [], {}, set()  # name -> [state, image]
        self.test_result = SimpleNamespace(returncode=0, stdout="PASS x\n", stderr="")
        for patch in (mock.patch.object(wb, "WB_HOME", self.home),
                      mock.patch.object(wb, "CONFIG_PATH", self.home / "config.json"),
                      mock.patch.object(wb, "CREDS_PATH", self.home / "credentials.json"),
                      mock.patch.object(wb, "GATEWAY_IMAGE", "new-gw"),
                      mock.patch.object(wb, "WORKBENCH_IMAGE", "new-wb"),
                      mock.patch.object(wb, "wait_gateway"),
                      mock.patch.object(wb, "podman", self.podman),
                      mock.patch.dict(os.environ, self.IMAGES)):
            patch.start()
            self.addCleanup(patch.stop)

    def podman(self, *a, **kw):
        self.calls.append(a)
        out = ""
        if a[0] == "ps":
            name = next((x.split("=", 2)[2] for x in a if x.startswith(f"label={wb.LABEL}=")), None)
            out = json.dumps([{"Names": [c], "State": v[0]} for c, v in self.containers.items()
                              if name is None or c.startswith(f"wb-{name}-")])
        elif a[1:2] == ("exists",):
            return SimpleNamespace(returncode=int(a[0] == "container" and a[2] not in self.containers), stdout="", stderr="")
        elif a[:2] == ("image", "inspect"):
            out = a[2]
        elif a[0] == "inspect":
            state, image = self.containers.get(a[1], ["", ""])
            if not state:
                return SimpleNamespace(returncode=1, stdout="", stderr="")
            out = {"{{.Image}}": image, "{{.State.Status}}": state,
                   "{{.State.Running}}": str(state == "running").lower()}.get(a[3], "<no value>")
        elif a[0] == "rm":
            self.containers.pop(a[-1], None)
        elif a[0] == "start":
            self.containers[a[-1]][0] = "running"
        elif a[0] == "run":
            name = a[a.index("--name") + 1]
            if name.endswith("-check"):
                return self.test_result
            if "-decoys-" in name:  # planting the decoys: gone at once
                return SimpleNamespace(returncode=0, stdout="", stderr="")
            if name in self.broken:
                raise wb.WbError("no")
            self.containers[name] = ["running", a[-1]]
            if name == "wb-_selftest-gw":
                (wb.wb_dir("_selftest") / "ca" / "mitmproxy-ca-cert.pem").write_text("ca")
                self.policy = json.loads((wb.wb_dir("_selftest") / "gateway" / "policy.json").read_text())
        return SimpleNamespace(returncode=0, stdout=out, stderr="")

    def workbench(self, name, mode="rc", gw="running", rc=None, run=None):
        d = self.home / "workbenches" / name
        (d / "ca").mkdir(parents=True)
        (d / "ca" / "mitmproxy-ca-cert.pem").write_text("ca")
        (d / "workbench.json").write_text(json.dumps({"name": name, "mode": mode, "repos": [], "grants": [], "github": "none"}))
        for part, state in (("gw", gw), ("rc", rc), ("run-1", run)):
            if state:
                self.containers[f"wb-{name}-{part}"] = [state, "old"]
        return d

    def step(self, name):
        with redirect_stdout(io.StringIO()) as out, mock.patch.object(sys, "stderr", io.StringIO()):
            wb.cmd_release(SimpleNamespace(step=name))
        return out.getvalue()

    def test_switch_moves_whatever_runs_and_nothing_else(self):
        self.workbench("live", rc="running")
        self.workbench("paused", rc="exited")
        self.workbench("headless", mode="run", run="exited")
        self.workbench("off", gw="exited", rc="exited")
        locked = self.workbench("locked")
        (locked / "logs").mkdir()
        (locked / "logs" / "lockdown.json").write_text("{}")
        out = self.step("switch")
        self.assertEqual({n: tuple(v) for n, v in self.containers.items()}, {
            "wb-live-gw": ("running", "new-gw"), "wb-live-rc": ("running", "new-wb"),
            "wb-paused-gw": ("running", "new-gw"),
            "wb-headless-gw": ("running", "new-gw"), "wb-headless-run-1": ("exited", "old"),
            "wb-off-gw": ("exited", "old"), "wb-off-rc": ("exited", "old"), "wb-locked-gw": ("running", "old")})
        self.assertIn("locked: locked", out)
        self.assertTrue((self.home / "workbenches" / "live" / "gateway" / "policy.json").exists())
        self.assertFalse(any(c[:2] == ("volume", "rm") for c in self.calls))

    def test_one_failure_doesnt_keep_the_others_back(self):
        for n in ("a", "c", "z"):
            self.workbench(n)
        self.workbench("b", mode="run", run="running")
        (self.home / "workbenches" / "c" / "workbench.json").write_text("{")
        self.broken = {"wb-a-gw"}
        with self.assertRaisesRegex(wb.WbError, "couldn't move a, b, c$"):
            self.step("switch")
        self.assertEqual(self.containers["wb-z-gw"], ["running", "new-gw"])
        self.assertEqual(self.containers["wb-b-gw"], ["running", "old"])  # a run needs it

    def test_stopped_containers_move_when_started(self):
        self.workbench("off", gw="exited", rc="exited")
        meta = wb.load_wb("off")
        with mock.patch.dict(os.environ):
            for variable in self.IMAGES:
                del os.environ[variable]
            wb.start_gateway(CFG, meta)  # no release: the old container is kept
            wb.start_rc(CFG, meta)
        self.assertEqual([v[1] for v in self.containers.values()], ["old", "old"])
        self.containers["wb-off-rc"][0] = self.containers["wb-off-gw"][0] = "exited"
        self.containers["wb-off-run-1"] = ["running", "old"]
        wb.start_gateway(CFG, meta)  # not during a run
        self.assertEqual(self.containers["wb-off-gw"], ["running", "old"])
        del self.containers["wb-off-run-1"]
        wb.start_gateway(CFG, meta)
        wb.start_rc(CFG, meta)
        self.assertEqual(self.containers, {"wb-off-gw": ["running", "new-gw"], "wb-off-rc": ["running", "new-wb"]})

    def test_busy(self):
        self.containers = {"wb-a-run-1": ["exited", "x"], "wb-a-gw": ["running", "x"], "wb-a-rc": ["running", "x"]}
        self.step("busy")
        for name, state in (("wb-a-run-2", "running"), ("wb-a-b-run-2", "created"), ("wb-a-run-2", "paused"),
                            ("wb-a-run-2", "stopping"), ("wb-_usage-check", "running")):
            self.containers = {name: [state, "x"]}
            with self.assertRaises(SystemExit) as e:
                self.step("busy")
            self.assertEqual(e.exception.code, 3, (name, state))

    def test_the_test_uses_no_secrets_and_cleans_up(self):
        (self.home / "config.json").write_text('{"github": {"auth": "app"}}')
        self.step("test")
        runs = [c for c in self.calls if c[0] == "run"]
        self.assertEqual([c[c.index("--name") + 1] for c in runs], ["wb-_selftest-gw", "wb-_selftest-check"])
        self.assertFalse(any(x == "--secret" or "/run/secrets" in x for c in runs for x in c))
        self.assertIn("new-wb", runs[1])
        self.assertEqual((self.policy["mode"], self.policy["secrets"]), ("enforce", []))
        self.assertEqual(self.containers, {})
        self.assertFalse(wb.wb_dir("_selftest").exists())
        for result, why in ((SimpleNamespace(returncode=1, stdout="PASS a\nFAIL leak\n", stderr=""), "FAIL leak"),
                            (SimpleNamespace(returncode=125, stdout="", stderr="no image"), "didn't run: no image")):
            self.test_result = result
            with self.assertRaisesRegex(wb.WbError, why):
                self.step("test")
            self.assertEqual(self.containers, {})

    def test_backup_leaves_out_sign_ins_and_keys(self):
        self.workbench("a")
        (self.home / "control").mkdir()
        for f in ("config.json", "control/plans.json", "control/github-user.json", "workbenches/a/requests.json"):
            (self.home / f).write_text(f)
        self.step("backup")
        self.step("backup")
        first, second = (self.home / "backups").iterdir()
        saved = {str(p.relative_to(first)) for p in first.rglob("*") if p.is_file()}
        self.assertEqual(saved, {"config.json", "control/plans.json", "workbenches/a/workbench.json",
                                 "workbenches/a/requests.json"})
        self.assertEqual((first / "config.json").stat().st_mode & 0o777, 0o600)
        self.assertEqual((first.stat().st_mode & 0o777, first.parent.stat().st_mode & 0o777), (0o700, 0o700))

    def test_check_and_missing_images(self):
        self.step("check")
        self.assertEqual(list(self.home.iterdir()), [])
        with mock.patch.object(wb, "podman", side_effect=wb.WbError("no socket")), \
                mock.patch.object(wb, "exists", return_value=True), self.assertRaisesRegex(wb.WbError, "no socket"):
            self.step("check")
        with mock.patch.object(wb, "exists", return_value=False), self.assertRaisesRegex(wb.WbError, "no image"):
            self.step("switch")
        for step in ("test", "switch", "check"):
            with mock.patch.dict(os.environ, {"WB_GATEWAY_IMAGE": ""}), self.assertRaisesRegex(wb.WbError, "must name"):
                self.step(step)


class Usage(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.patch = mock.patch.object(wb, "WB_HOME", Path(self.tmp.name))
        self.patch.start()

    def tearDown(self):
        self.patch.stop()
        self.tmp.cleanup()

    def test_last_reading_wins_and_broken_lines_are_skipped(self):
        r = wb.parse_usage([limits(0.1), '{"type":"assistant"' + limits(0.5), "[]",
                            limits(1, 0)])
        self.assertEqual((r["windows"]["five_hour"]["used"], r["windows"]["seven_day"]["used"]),
                         (1, 0))
        self.assertEqual(r["windows"]["five_hour"]["resetsAt"], wb.iso(1795909200))
        self.assertIsNone(wb.parse_usage([]))

    def test_anything_odd_is_unknown_not_zero(self):
        for bad in (None, "0.5", True, -0.1, 11, float("nan"), float("inf")):
            self.assertIsNone(wb.parse_usage([limits(bad)]), bad)
            self.assertIsNone(wb.parse_usage([limits(0.5, bad)]), bad)
        windows = {"five_hour": {"utilization": 0.1, "resetsAt": 1795909200}}
        for raw in (None, [], {}, "x", windows, {**windows, "seven_day": {"utilization": 0.1}},
                    {**windows, "seven_day": {"utilization": 0.1, "resetsAt": "soon"}},
                    {**windows, "seven_day": {"utilization": 0.1, "resetsAt": 10**12}}):
            # Not even if an older event was fine.
            self.assertIsNone(wb.parse_usage([limits(), limits(unifiedWindows=raw)]), raw)

    def test_only_a_newer_reading_replaces_the_saved_one(self):
        at = lambda: wb.read_json(wb.usage_path())["at"]
        new, old = wb.parse_usage([limits(0.5)]), wb.parse_usage([limits(0.1)])
        wb.save_usage(new, "2026-11-29T12:00:00Z", "check")
        wb.save_usage(old, "2026-11-29T11:00:00Z", "run")
        wb.save_usage(None, "2026-11-29T13:00:00Z", "run")
        self.assertEqual(at(), "2026-11-29T12:00:00Z")
        self.assertEqual(wb.usage_path().stat().st_mode & 0o777, 0o600)
        wb.usage_path().write_text("{broken")
        wb.save_usage(old, "2026-11-29T11:00:00Z", "run")
        self.assertEqual(at(), "2026-11-29T11:00:00Z")

    def probe(self, stdout):
        calls = []

        def podman(*args, **kw):
            calls.append(args)
            return SimpleNamespace(returncode=0, stdout=stdout if args[0] == "run" else "",
                                   stderr="")
        with mock.patch.object(wb, "podman", podman), \
                mock.patch.object(wb, "need_secret"), \
                mock.patch.object(wb, "ensure_networks"), \
                mock.patch.object(wb, "start_gateway"):
            try:
                return wb.probe_usage(CFG), calls
            except wb.WbError as e:
                return e, calls

    def test_probe_is_locked_down(self):
        reading, calls = self.probe(limits(0.4))
        self.assertEqual((reading["source"], reading["windows"]["five_hour"]["used"]),
                         ("check", 0.4))
        [run] = [c for c in calls if c[0] == "run"]
        for flag in ("--read-only", "--cap-drop", "--timeout", "--strict-mcp-config",
                     "--no-session-persistence"):
            self.assertIn(flag, run)
        self.assertEqual(run[run.index("--tools") + 1], "")
        self.assertEqual(run[run.index("--network") + 1], "wb-_usage")
        self.assertNotIn("--secret", run)  # the gateway has the token
        self.assertIn(f"CLAUDE_CODE_OAUTH_TOKEN={wb.CLAUDE_PLACEHOLDER}", run)
        mounts = [run[i + 1] for i, a in enumerate(run) if a == "-v"]
        self.assertEqual(len(mounts), 1)
        self.assertTrue(mounts[0].endswith("gateway-ca.pem:ro"))
        self.assertFalse(any(a.startswith("GH_TOKEN=") for a in run))
        policy = wb.read_json(wb.wb_dir("_usage") / "gateway" / "policy.json")
        self.assertEqual((policy["allow"], policy["secrets"], policy["mode"]),
                         (["api.anthropic.com"], [wb.claude_secret()], "enforce"))
        self.assertIsNone(wb.NAME_RE.match("_usage"))

    def test_failed_probe_cleans_up_and_keeps_no_reading(self):
        err, calls = self.probe("no events")
        self.assertIsInstance(err, wb.WbError)
        self.assertFalse(wb.usage_path().exists())
        self.assertEqual(calls[-1], ("network", "rm", "-f", "wb-_usage-egress"))
        self.assertIn(("rm", "-f", "--ignore", "wb-_usage-gw"), calls[-4:])


SCRIPT = (ROOT / "image" / "scripts" / "run-issue.sh").read_text()
PROMPT_FILE = '"$(cat "/usr/local/share/workbench/$prompt_file")"'  # only in the image
assert PROMPT_FILE in SCRIPT, "update PROMPT_FILE: run-issue.sh changed"


def have(*tools):
    return all(subprocess.run(["sh", "-c", f"command -v {t}"], capture_output=True).returncode == 0
               for t in tools)


@unittest.skipUnless(have("bash", "git", "jq"), "needs bash, git and jq")
class Checkouts(unittest.TestCase):
    """run-issue.sh's pruning and restore, with real git and no network."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name).resolve()
        self.runs = self.root / "runs"
        self.runs.mkdir()
        for name in ("a", "b"):
            src = self.root / "remote" / "O" / f"{name}.git"
            subprocess.run(["git", "init", "-q", str(src)], check=True)
            subprocess.run(["git", "-C", str(src), "-c", "user.name=t", "-c", "user.email=t@t",
                            "commit", "-q", "--allow-empty", "-m", "x"], check=True)

    def tearDown(self):
        self.tmp.cleanup()

    def sh(self, code, **env):
        # The functions only: everything up to the command dispatch.
        head = SCRIPT.split("\ncase $cmd in\n")[0]
        head = head.replace("runs=/workspace/runs", f"runs={self.runs}")
        head = head.replace(PROMPT_FILE, '""')
        return subprocess.run(
            ["bash", "-c", head + "\n" + code, "run-issue.sh", "resume", "O/a"],
            text=True, capture_output=True,
            env={**os.environ, "WB_RUN_ID": "cur", "WB_RUNS_KEEP": "2", "WB_REPOS": "O/a O/b",
                 "GIT_CONFIG_COUNT": "1", "GIT_TERMINAL_PROMPT": "0",
                 "GIT_CONFIG_KEY_0": f"url.{self.root}/remote/.insteadOf",
                 "GIT_CONFIG_VALUE_0": "https://github.com/", **env})

    def test_prune_keeps_resumable_runs(self):
        for i, n in enumerate(["old", "blocked", "r1", "r2", "r3"]):
            (self.runs / n).mkdir()
            os.utime(self.runs / n, (1000 + i, 1000 + i))
        r = self.sh("prune_checkouts", WB_KEEP_RUNS="blocked")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(sorted(p.name for p in self.runs.iterdir()), ["blocked", "r2", "r3"])

    def test_missing_checkout_is_cloned_and_reported(self):
        r = self.sh('restore; echo "$restored"')
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertTrue((self.runs / "cur" / "a" / ".git").exists())
        self.assertTrue((self.runs / "cur" / "b" / ".git").exists())
        self.assertIn("Uncommitted and unpushed work is lost", r.stdout)

    def test_existing_checkout_is_untouched_and_new_repo_added(self):
        self.sh("WB_REPOS=O/a; restore")
        (self.runs / "cur" / "a" / "wip").write_text("x")
        r = self.sh('restore; echo "$restored"')
        self.assertNotIn("lost", r.stdout)
        self.assertIn("O/b was cloned", r.stdout)
        self.assertTrue((self.runs / "cur" / "a" / "wip").exists())

    def issue_prompt(self, issue=None, comments=None, **env):
        """The whole `issue` command, with stand-ins for gh and claude."""
        shutil.rmtree(self.runs / "cur", ignore_errors=True)
        stubs = self.root / "bin"
        stubs.mkdir(exist_ok=True)
        issue = {"number": 7, "title": "GH TITLE", "body": "GH BODY", "html_url": "u",
                 "user": {"login": "Me"}, **(issue or {})}
        if comments is None:
            comments = [[{"user": {"login": "me"}, "body": "GH COMMENT"}]]
        (self.root / "issue.json").write_text(json.dumps(issue))
        # What `gh api --paginate --slurp` prints: a list of pages.
        (self.root / "comments.json").write_text(
            comments if isinstance(comments, str) else json.dumps(comments))
        (stubs / "gh").write_text(
            f"#!/bin/sh\ntouch {self.root}/gh-called\n"
            f'case "$*" in *--slurp*/comments*) cat {self.root}/comments.json;;\n'
            f'"api repos/O/a/issues/7") cat {self.root}/issue.json;; *) exit 1;; esac\n')
        (self.root / "prompt").unlink(missing_ok=True)
        (stubs / "claude").write_text(
            f'#!/bin/sh\nfor a; do :; done\nprintf %s "$a" > {self.root}/prompt\n')
        for f in stubs.iterdir():
            f.chmod(0o755)
        script = SCRIPT.replace("runs=/workspace/runs", f"runs={self.runs}").replace(
            PROMPT_FILE, '""')
        r = subprocess.run(
            ["bash", "-c", script, "run-issue.sh", "issue", "O/a", "7"],
            text=True, capture_output=True,
            env={**os.environ, "PATH": f"{stubs}:{os.environ['PATH']}", "WB_RUN_ID": "cur",
                 "WB_RUNS_KEEP": "2", "WB_REPOS": "O/a", "GIT_CONFIG_COUNT": "1",
                 "GIT_CONFIG_KEY_0": f"url.{self.root}/remote/.insteadOf",
                 "GIT_CONFIG_VALUE_0": "https://github.com/",
                 "WB_TRUSTED_AUTHORS": '["me","helper[bot]"]', **env})
        prompt = self.root / "prompt"
        return r, prompt.read_text() if prompt.exists() else None

    def test_approved_text_is_used_and_github_is_not_read(self):
        body = 'Line 1\n$(touch pwned) `id` "q" \\n æøå'
        r, prompt = self.issue_prompt(
            WB_APPROVED_ISSUE=json.dumps({"title": "OK TITLE", "body": body}))
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("Resolve GitHub issue O/a#7: OK TITLE", prompt)
        self.assertIn(f"<issue>\n{body}\n</issue>", prompt)
        self.assertIn("version the user approved", prompt)
        self.assertNotIn("GH ", prompt)
        self.assertNotIn("<comments>", prompt)
        self.assertFalse((self.root / "gh-called").exists())
        self.assertFalse(list(self.root.rglob("pwned")))

    def test_bad_approved_text_never_falls_back_to_github(self):
        for bad in ("not json", "{}", '{"title":"T","body":null}', "[]"):
            r, prompt = self.issue_prompt(WB_APPROVED_ISSUE=bad)
            self.assertEqual((r.returncode, prompt), (1, None), bad)
            self.assertIn("could not load issue", r.stdout)
            self.assertFalse((self.root / "gh-called").exists(), bad)

    def test_ordinary_runs_still_read_the_issue(self):
        r, prompt = self.issue_prompt()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("GH TITLE", prompt)
        self.assertIn("me: GH COMMENT", prompt)
        self.assertNotIn("version the user approved", prompt)
        self.assertNotIn("left out", r.stdout)

    def test_issues_by_others_are_refused(self):
        for issue, env in (({"user": {"login": "stranger"}}, {}), ({"user": None}, {}),
                           ({"user": {"login": "helper"}}, {}),  # the bot's name, as a person
                           ({"user": {"login": "stranger"}, "trusted": True, "approved": True}, {}),
                           ({}, {"WB_TRUSTED_AUTHORS": "[]"}), ({}, {"WB_TRUSTED_AUTHORS": '[""]'})):
            r, prompt = self.issue_prompt(issue=issue, **env)
            self.assertEqual((r.returncode, prompt), (1, None), (issue, env))
            self.assertIn("isn't a trusted author", r.stdout)
            self.assertNotIn("GH BODY", r.stdout)

    def test_only_trusted_comments_reach_the_prompt(self):
        def by(login, body):
            return {"user": login and {"login": login}, "body": body}

        r, prompt = self.issue_prompt(comments=[
            [by("ME", "KEEP 1"), by("stranger", "EVIL 1"), by("helper", "EVIL 2")],
            [by(None, "EVIL 3"), by("helper[bot]", "KEEP 2"), by("me", None)]])
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("KEEP 1", prompt)
        self.assertIn("KEEP 2", prompt)
        self.assertNotIn("EVIL", prompt + r.stdout)
        self.assertIn("left out 3 comment(s)", r.stdout)
        r, prompt = self.issue_prompt(comments=[[by("stranger", "EVIL")]])
        self.assertNotIn("<comments>", prompt)

    def test_incomplete_answers_stop_the_run(self):
        for kw in ({"comments": ""}, {"comments": "{}"}, {"comments": "not json"},
                   {"issue": {"title": None}}, {"issue": {"pull_request": {}}},
                   {"WB_TRUSTED_AUTHORS": "not json"}):
            r, prompt = self.issue_prompt(**kw)
            self.assertEqual((r.returncode, prompt), (1, None), kw)
            self.assertIn("could not load issue", r.stdout)

    def test_clear_failures(self):
        r = self.sh(f'repo=O/gone; dir={self.runs}/cur/gone; restore')
        self.assertEqual(r.returncode, 1)
        last = json.loads(r.stdout.strip().splitlines()[-1])
        self.assertTrue(last["error"])
        self.assertIn("cannot resume", last["msg"])
        bad = self.runs / "cur" / "junk"
        bad.mkdir(parents=True)
        (bad / "file").write_text("x")
        r = self.sh(f"dir={bad}; restore")
        self.assertIn("not a git checkout", r.stdout)
        self.assertEqual(r.returncode, 1)


if __name__ == "__main__":
    unittest.main()
