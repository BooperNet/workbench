"""Tests for propose_plan. They need no mitmproxy:

    python3 -m unittest -v test_agent_api     (from gateway/)
"""

import copy
import json
import os
import tempfile
import unittest

from agent_api import AgentApi, ToolError

AGENT = {"run": "r1", "credentials": [{"name": "npm", "description": "d"}],
         "reserved_env": {"names": ["PATH"], "prefixes": ["LD_"], "suffixes": []}}


def issue(key, deps=(), **kw):
    return {"key": key, "title": f"Issue {key}", "body": "Do it.", "repo": "o/r",
            "priority": "P1", "dependsOn": list(deps),
            "phase": "one", **kw}


def proposal(**kw):
    return {"title": "Plan", "summary": "## Why\nBecause.",
            "issues": [issue("a"), issue("b", ["a"])],
            "workbench": {"grants": [{"repo": "o/r", "contents": "write"}],
                          "hosts": ["registry.npmjs.org"],
                          "credentials": [{"name": "npm", "envVar": "NPM_TOKEN"}],
                          "variables": [{"name": "REGION", "value": "eu-west-1"}]},
            "needs": {"credentials": [{"name": "deploy-key", "description": "deploys",
                                       "hosts": ["deploy.example.com"], "scope": "write",
                                       "delivery": "injected", "reason": "to deploy"}],
                      "hosts": [{"host": "example.com", "reason": "docs"}],
                      "manual": [{"text": "enable Pages", "reason": "hosting"}],
                      "outside": []},
            "risks": ["slow"], "questions": ["which region?"], **kw}


class SubmitResult(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.api = AgentApi(self.dir.name)

    def submit(self, result):
        return self.api.call("submit_result", {"result": result}, AGENT, lambda h: False)

    def stored(self):
        path = os.path.join(self.dir.name, "results.jsonl")
        if not os.path.exists(path):
            return []
        with open(path) as f:
            return [json.loads(x) for x in f]

    def test_stored_as_data(self):
        text = self.submit({"verdict": "pass", "findings": []})
        [e] = self.stored()
        self.assertEqual((e["event"], e["run"], e["result"]), ("result", "r1", {"verdict": "pass", "findings": []}))
        self.assertRegex(e["id"], r"^jr-[0-9a-f]{8}$")
        self.assertIn(f"SUBMITTED: {e['id']}", text)

    def test_refused(self):
        for result, why in (("text", "must be an object"), ([1], "must be an object"),
                            ({"x": "a" * (101 * 1024)}, "larger than"),
                            ({"evidence": "token ghp_" + "A" * 36}, "don't quote it")):
            with self.assertRaises(ToolError) as cm:
                self.submit(result)
            self.assertIn(why, str(cm.exception))
        self.assertEqual(self.stored(), [])
        with self.assertRaises(ToolError):
            self.api.call("submit_result", {"result": {}, "extra": 1}, AGENT, lambda h: False)

    def test_daily_limit(self):
        for _ in range(50):
            self.submit({"verdict": "pass"})
        with self.assertRaises(ToolError):
            self.submit({"verdict": "pass"})


class ProposePlan(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.api = AgentApi(self.dir.name)

    def propose(self, agent=AGENT, **kw):
        return self.api.call("propose_plan", proposal(**kw), agent, lambda h: False)

    def rejected(self, text=None, **kw):
        with self.assertRaises(ToolError) as cm:
            self.propose(**kw)
        if text:
            self.assertIn(text, str(cm.exception))
        self.assertFalse(self.stored())

    def stored(self):
        path = os.path.join(self.dir.name, "proposals.jsonl")
        if not os.path.exists(path):
            return []
        with open(path) as f:
            return [json.loads(x) for x in f]

    def test_only_the_planners_repos(self):
        agent = {**AGENT, "repos": ["O/R", "o/docs"]}
        self.assertIn("revision 1", self.propose(agent))  # case doesn't matter
        grant = {"repo": "o/infra", "contents": "read"}
        for what, kw in (("issue b is in o/infra", {"issues": [issue("a"), issue("b", repo="o/infra")]}),
                         ("issue a (replaces) is in o/infra", {"issues": [issue("a", replaces="o/infra#3")]}),
                         ("a workbench grant is in o/infra", {"workbench": {"grants": [grant]}})):
            before = len(self.stored())
            with self.assertRaises(ToolError) as cm:
                self.propose(agent, **kw)
            self.assertIn(what, str(cm.exception))
            self.assertIn("needs.outside", str(cm.exception))
            self.assertIn("O/R, o/docs", str(cm.exception))
            self.assertEqual(len(self.stored()), before)
        # Policies from before the check had no repos: nothing is refused.
        self.assertIn("revision", self.propose(AGENT, issues=[issue("a", repo="o/infra")]))

    def test_valid_is_stored(self):
        self.assertIn("revision 1", self.propose())
        [e] = self.stored()
        self.assertEqual((e["event"], e["run"], e["revision"]), ("proposal", "r1", 1))
        self.assertRegex(e["id"], r"^pp-[0-9a-f]{8}$")
        self.assertEqual(e["proposal"]["issues"][1]["dependsOn"], ["a"])
        self.assertEqual(e["proposal"]["workbench"]["grants"][0]["issues"], "none")

    def test_minimal(self):
        self.api.call("propose_plan", {"title": "t", "summary": "s", "issues": []},
                      AGENT, lambda h: False)
        self.assertEqual(len(self.stored()), 1)

    def test_cycle_rejected(self):
        self.rejected("cycle", issues=[issue("a", ["c"]), issue("b", ["a"]), issue("c", ["b"])])
        self.rejected("itself", issues=[issue("a", ["a"])])
        self.rejected("isn't in", issues=[issue("a", ["zz"])])

    def test_unknown_credential_rejected(self):
        wb = proposal()["workbench"]
        wb["credentials"] = [{"name": "nope", "envVar": "NOPE_TOKEN"}]
        self.rejected("no stored credential", workbench=wb)

    def test_oversize_rejected(self):
        big = [issue(f"k{i}", body="x" * 19000) for i in range(10)]
        self.rejected("larger than", issues=big)
        self.rejected("more than", issues=[issue(f"k{i}") for i in range(41)])
        self.rejected("longer than", summary="x" * 20001)

    def test_replace_bumps_revision(self):
        self.propose()
        self.assertIn("revision 2", self.propose(title="Better plan"))
        other = dict(AGENT, run="r2")
        self.assertIn("revision 1", self.propose(agent=other))
        self.assertEqual([(e["run"], e["revision"]) for e in self.stored()],
                         [("r1", 1), ("r1", 2), ("r2", 1)])
        self.assertEqual(self.stored()[1]["proposal"]["title"], "Better plan")

    def test_edits_replace_existing_issues(self):
        self.propose(issues=[issue("a", replaces="o/r#12"),
                             issue("b", ["a", "o/r#13"])])
        issues = self.stored()[0]["proposal"]["issues"]
        self.assertEqual((issues[0]["replaces"], issues[1]["dependsOn"]), ("o/r#12", ["a", "o/r#13"]))
        self.assertNotIn("replaces", issues[1])
        for text, kw in (("replaces must be", [issue("a", replaces="not a ref")]),
                         ("replaced by two", [issue("a", replaces="o/r#1"),
                                              issue("b", replaces="O/R#1")])):
            with self.assertRaises(ToolError) as cm:
                self.propose(issues=kw)
            self.assertIn(text, str(cm.exception))

    def test_revision_cap(self):
        for n in range(5):
            self.assertIn(f"revision {n + 1}", self.propose())
        with self.assertRaises(ToolError) as cm:
            self.propose()
        self.assertIn("limit of 5 revisions", str(cm.exception))
        self.assertEqual(len(self.stored()), 5)
        self.assertIn("revision 1", self.propose(agent=dict(AGENT, run="r2")))

    def test_unknown_keys_rejected(self):
        with self.assertRaises(ToolError):
            self.api.call("propose_plan", {**proposal(), "extra": 1}, AGENT, lambda h: False)
        bad = proposal()
        bad["issues"][0]["assignee"] = "me"
        self.rejected("unknown key", **bad)
        bad = proposal()
        bad["workbench"]["grants"][0]["admin"] = "write"
        self.rejected("unknown key", **bad)

    def test_secret_looking_values_rejected(self):
        for text in ("ghp_" + "a1B2c3D4" * 4, "sk-" + "x" * 30,
                     "-----BEGIN RSA PRIVATE KEY-----", "Bearer " + "A" * 30,
                     "Zk3" + "aB9xQ" * 9):
            self.rejected("credential value", summary=text)
        wb = proposal()["workbench"]
        wb["variables"] = [{"name": "TOKEN_X", "value": "ghp_" + "a1B2c3D4" * 4}]
        self.rejected("credential value", workbench=wb)
        self.propose(summary="Commit " + "a" * 40 + " and ordinary words")  # plain hex is fine

    def test_field_checks(self):
        # An agent can't propose turning off the network limits.
        wb_off = copy.deepcopy(proposal()["workbench"])
        wb_off["logOnly"] = True
        self.rejected("unknown key logOnly", workbench=wb_off)
        # Estimates were removed: an old-style issue is refused, so the agent sees it.
        for bad in (issue("a", priority="P3"), issue("a", estimateTokens=50000),
                    issue("a", repo="nope"), issue("a b")):
            self.rejected(issues=[bad])
        self.rejected(issues=[issue("a"), issue("a")])
        wb = copy.deepcopy(proposal()["workbench"])
        wb["variables"] = [{"name": "PATH", "value": "x"}]
        self.rejected("reserved", workbench=wb)
        wb = copy.deepcopy(proposal()["workbench"])
        wb["hosts"] = ["localhost.internal"]
        self.rejected(workbench=wb)
        needs = proposal()["needs"]
        needs["credentials"][0]["delivery"] = "pasted"
        self.rejected("delivery", needs=needs)

    def test_daily_limit(self):
        for n in range(20):
            self.propose(agent=dict(AGENT, run=f"r{n}"))
        with self.assertRaises(ToolError) as cm:
            self.propose(agent=dict(AGENT, run="r99"))
        self.assertIn("24 hours", str(cm.exception))
        self.assertEqual(len(self.stored()), 20)


if __name__ == "__main__":
    unittest.main()


class RequestPreview(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.api = AgentApi(self.dir.name)

    def ask(self, port, agent=AGENT):
        return self.api.call("request_preview", {"port": port, "reason": "show the UI"},
                             agent, lambda h: False)

    def stored(self):
        path = os.path.join(self.dir.name, "requests.jsonl")
        with open(path) as f:
            return [json.loads(x) for x in f]

    def test_stored(self):
        self.assertIn("was sent to the user", self.ask(5173))
        [r] = self.stored()
        self.assertEqual((r["kind"], r["port"], r["run"]), ("preview", 5173, "r1"))
        self.assertIn("Already requested", self.ask(5173))
        self.ask(3000)  # another port is another request
        self.assertEqual(len(self.stored()), 2)

    def test_bad_ports(self):
        for port in (80, 0, 65536, "5173", 5173.0, True, None):
            with self.assertRaises(ToolError, msg=repr(port)):
                self.ask(port)

    def test_already_on(self):
        agent = {**AGENT, "preview": {"port": 5173, "url": "https://pv-t.example.dev"}}
        self.assertIn("already shown at https://pv-t.example.dev", self.ask(5173, agent))
        self.assertIn("Port 5173 is shown now", self.ask(3000, agent))


class InteractiveRequests(unittest.TestCase):
    def test_no_blocked_advice_without_a_run(self):
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        api = AgentApi(d.name)
        text = api.call("request_egress", {"domain": "example.org", "reason": "docs"},
                        {**AGENT, "run": None}, lambda h: False)
        self.assertIn("control panel", text)
        self.assertNotIn("BLOCKED", text)
        self.assertIn("BLOCKED", api.call("request_egress", {"domain": "example.com", "reason": "docs"},
                                          AGENT, lambda h: False))
