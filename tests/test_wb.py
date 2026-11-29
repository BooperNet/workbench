"""Tests for bin/wb. Run with `make test` (inside the gateway image, so the
default GitHub deny rules are checked against the gateway's real matcher)."""

import importlib.machinery
import importlib.util
import json
import sys
import unittest
from pathlib import Path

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
        self.assertEqual(p["secrets"], [])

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
        s = wb.build_policy(CFG, w)["secrets"][-1]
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
        self.assertEqual(len(policy["secrets"]), 0)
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
        self.assertEqual(env, {})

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


def wb_args(*argv):
    import argparse
    ns = argparse.Namespace(name="t", issue=None, prompt=None, prompt_stdin=False, title=None, by=None,
                            json=True, detach=True)
    it = iter(argv)
    for a in it:
        key = a.lstrip("-").replace("-", "_")
        ns.__dict__[key] = True if key == "prompt_stdin" else next(it)
    return ns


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


if __name__ == "__main__":
    unittest.main()
