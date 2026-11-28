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
WB = {"name": "t", "mode": "run", "repos": ["BooperNet/hello", "BooperNet/docs"],
      "allow": ["example.com"], "github": "none", "log_only": False}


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
        s = wb.build_policy(cfg, {**WB, "github": "app"})["secrets"][0]
        self.assertEqual(s["source"]["repositories"], ["hello", "docs"])
        self.assertNotIn("workflows", s["source"]["permissions"])
        self.assertNotIn("administration", s["source"]["permissions"])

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


if __name__ == "__main__":
    unittest.main()
