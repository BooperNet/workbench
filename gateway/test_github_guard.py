"""Tests for the GitHub write allowlist (see github_guard.py)."""

import json
import unittest

import github_guard as guard

R = "/repos/BooperNet/hello"
JSON = {"content-type": "application/json; charset=utf-8"}
OLD, NEW, ZERO = b"a" * 40, b"b" * 40, b"0" * 40


def pkt(data):
    return b"%04x" % (len(data) + 4) + data


def push(*refs, new=NEW, prefix=b""):
    caps = b"\0 report-status side-band-64k agent=git/2.47.3"
    lines = [OLD + b" " + new + b" " + r.encode() + (caps if i == 0 else b"")
             for i, r in enumerate(refs)]
    return prefix + b"".join(pkt(x) for x in lines) + b"0000PACK..."


def gql(query, **extra):
    return json.dumps({"query": query, **extra}).encode()


class Case(unittest.TestCase):
    def rest(self, method, path, host="api.github.com", headers=JSON, body=b"{}"):
        return guard.check(method, host, path, headers, body)

    def push(self, body, headers=None, path="/BooperNet/hello.git/git-receive-pack"):
        return guard.check("POST", "github.com", path, headers or {}, body)

    def graphql(self, body, headers=JSON, path="/graphql", method="POST"):
        return guard.check(method, "api.github.com", path, headers, body)


class Rest(Case):
    def test_reads(self):
        for path in (R, R + "/contents/a%20b?ref=wb/x", R + "/issues?state=all", "/zen",
                     "/repos/BooperNet/graphql-x/pulls?state=all"):
            self.assertIsNone(self.rest("GET", path), path)
            self.assertIsNone(self.rest("HEAD", path), path)

    def test_agent_work(self):
        for method, path in (
            ("POST", "/pulls"), ("PATCH", "/pulls/3"), ("POST", "/pulls/3/comments"),
            ("POST", "/pulls/3/comments/9/replies"), ("POST", "/issues"),
            ("PATCH", "/issues/3"), ("POST", "/issues/3/comments"),
            ("POST", "/issues/3/labels"), ("POST", "/issues/3/assignees"),
            # Both seen in real runs: agents split up issues this way.
            ("POST", "/issues/3/sub_issues"), ("POST", "/issues/3/dependencies/blocked_by"),
        ):
            self.assertIsNone(self.rest(method, R + path), path)

    def test_other_writes_refused(self):
        for method, path in (
            ("PATCH", "/git/refs/heads/main"), ("POST", "/git/refs/heads/main"),
            ("POST", "/git/refs"), ("POST", "/git/commits"), ("POST", "/git/tags"),
            ("PUT", "/contents/README.md"), ("DELETE", "/contents/README.md"),
            ("PUT", "/pulls/3/merge"), ("POST", "/merges"), ("POST", "/merge-upstream"),
            # Writes to the PR's head branch, which can be main.
            ("PUT", "/pulls/3/update-branch"),
            ("POST", "/pulls/3/reviews"), ("POST", "/branches/main/rename"),
            ("POST", "/releases"), ("POST", "/statuses/abc"), ("POST", "/check-runs"),
            ("POST", "/dispatches"), ("POST", "/forks"), ("PATCH", ""), ("PUT", "/issues/3/lock"),
            ("DELETE", "/issues/3/sub_issue"), ("OPTIONS", "/pulls"), ("BREW", "/pulls"),
        ):
            self.assertIsNotNone(self.rest(method, R + path), f"{method} {path}")

    def test_bodies_must_be_readable_json(self):
        path = R + "/issues/3/comments"
        self.assertIsNone(self.rest("POST", path, body=b""))
        self.assertIsNone(self.rest("POST", path, body=b'{"body":"x"}'))
        for body in (None, b"body=x", b'{"a":1,"a":2}', '{"body":"x"}'.encode("utf-16"),
                     b"[" * 100_000 + b"]" * 100_000):
            self.assertIsNotNone(self.rest("POST", path, body=body), (body or b"")[:20])
        self.assertIsNotNone(self.rest("POST", path, headers={**JSON, "content-encoding": "gzip"}))

    def test_nesting_has_a_fixed_limit(self):
        path, n = R + "/issues", guard.MAX_JSON_DEPTH
        for opening, closing in ((b"[", b"]"), (b'{"a":', b"}")):
            def nested(depth):
                return opening * depth + b"1" + closing * depth
            self.assertIsNone(self.rest("POST", path, body=nested(n)))
            for depth in (n + 1, n + 100, 100_000):
                self.assertIn("nested too deeply", self.rest("POST", path, body=nested(depth)) or "", depth)
            for depth, ok in ((n - 1, True), (n, False)):  # the request itself is one level
                body = b'{"query":"{a}","variables":' + nested(depth) + b"}"
                self.assertEqual(self.graphql(body) is None, ok, depth)

    def test_path_tricks_refused(self):
        for path in (R + "/pulls/3/../../git/refs", R + "/pulls/", R + "//pulls",
                     R + "/pulls%2f3", R + "/pulls/3%2fmerge", R + "/pulls\n",
                     R + "/issues/\u0663", R + "/pulls?_method=PUT", "/graphql/", "//graphql"):
            self.assertIsNotNone(self.rest("POST", path), path)

    def test_method_override_refused(self):
        for h in ("x-http-method-override", "x-http-method", "x-method-override"):
            self.assertIsNotNone(self.rest("POST", R + "/pulls", headers={**JSON, h: "PUT"}))
            self.assertIsNotNone(self.rest("GET", R, headers={h: "DELETE"}))

    def test_other_github_hosts_are_read_only(self):
        for host in ("uploads.github.com", "gist.github.com", "github.com"):
            self.assertIsNone(self.rest("GET", "/x", host=host))
            self.assertIsNotNone(self.rest("POST", R + "/pulls", host=host))

    def test_hosts(self):
        for host in ("github.com", "api.github.com", "uploads.github.com"):
            self.assertTrue(guard.is_github(host))
        for host in ("notgithub.com", "github.com.evil.example", "ghcr.io"):
            self.assertFalse(guard.is_github(host))


class Push(Case):
    def test_fetch(self):
        self.assertIsNone(self.push(b"anything", {"content-encoding": "gzip"},
                                    "/BooperNet/hello.git/git-upload-pack"))

    def test_wb_branches(self):
        self.assertIsNone(self.push(push("refs/heads/wb/issue-3-x")))
        self.assertIsNone(self.push(push("refs/heads/wb/a", "refs/heads/wb/b")))
        self.assertIsNone(self.push(push("refs/heads/wb/a"), path="/BooperNet/hello/git-receive-pack"))
        self.assertIsNone(self.push(push("refs/heads/wb/a", prefix=pkt(b"shallow " + OLD + b"\n"))))

    def test_auth_probe(self):
        self.assertIsNone(self.push(b"0000"))

    def test_other_refs_refused(self):
        for ref in ("refs/heads/main", "refs/heads/master", "refs/heads/release", "refs/heads/wb",
                    "refs/heads/wb/", "refs/heads/wbx/a", "refs/heads/wb/../main",
                    "refs/heads/wb//a", "refs/heads/WB/a", "refs/tags/v1", "refs/tags/wb/v1",
                    "refs/pull/1/head", "refs/notes/wb/x"):
            self.assertIn("only push to wb/", self.push(push(ref)) or "", ref)

    def test_every_command_is_checked(self):
        many = [f"refs/heads/wb/{i}" for i in range(2000)]  # over 64 KiB
        self.assertIsNone(self.push(push(*many)))
        self.assertIsNotNone(self.push(push(*many, "refs/heads/main")))

    def test_main_in_the_pack_is_fine(self):
        self.assertIsNone(self.push(push("refs/heads/wb/a") + b" refs/heads/main\n"))

    def test_delete_refused(self):
        self.assertIn("deleting", self.push(push("refs/heads/wb/a", new=ZERO)))

    def test_unreadable_refused(self):
        good = push("refs/heads/wb/a")
        for body in (None, b"", b"000", b"zzzz", b"0001", b"0004", b"+0a0", b"ffff" + good[4:],
                     good[:40], pkt(OLD + b" " + NEW + b" refs/heads/wb/a"),
                     pkt(b"push-cert\0caps") + b"0000", pkt(b"hello") + b"0000"):
            self.assertIsNotNone(self.push(body), body)

    def test_compressed_refused(self):
        self.assertIsNotNone(self.push(push("refs/heads/wb/a"), {"content-encoding": "gzip"}))


class GraphQL(Case):
    def test_queries(self):
        for q in ("{viewer{login}}", "query{viewer{login}}", "# mutation{x}\nquery Q{a}",
                  'query Q($a:I={b:[1,-2.5e3],c:"}"},$n:[ID!]!)@d(x:1){a(x:$a){...F ... on T{b}}} '
                  "fragment F on T @e{mergePullRequest}", '{a(b:"mutation{mergePullRequest}")}'):
            self.assertIsNone(self.graphql(gql(q)), q)

    def test_allowed_mutations(self):
        for name in guard.GRAPHQL_MUTATIONS:
            q = "mutation M($input:X!){r:%s(input:$input)@d(a:1){clientMutationId}}" % name
            self.assertIsNone(self.graphql(gql(q, variables={"input": {}}, operationName="M")))

    def test_text_in_variables_is_fine(self):
        q = "mutation($b:String!){addComment(input:{body:$b}){clientMutationId}}"
        self.assertIsNone(self.graphql(gql(q, variables={"b": 'mergePullRequest """ \r é'})))

    def test_other_mutations_refused(self):
        for name in ("mergePullRequest", "enablePullRequestAutoMerge", "enqueuePullRequest",
                     "mergeBranch", "createCommitOnBranch", "createRef", "updateRef", "updateRefs",
                     "deleteRef", "updatePullRequestBranch", "revertPullRequest",
                     "createLinkedBranch", "addPullRequestReview", "submitPullRequestReview",
                     "deleteIssue", "transferIssue", "somethingNew"):
            self.assertIn(name, self.graphql(gql("mutation{%s(input:{}){x}}" % name)) or "", name)

    def test_hidden_mutations_refused(self):
        ok = "addComment(input:{}){x}"
        bad = "updateRef(input:{}){x}"
        for q in (
            f"mutation{{{ok} {bad}}}",
            f"mutation{{addComment:{bad}}}",  # alias
            f"mutation{{addComment#\n:\n{bad}}}",
            f"query A{{a}} mutation B{{{bad}}}",
            f"{{a}} mutation{{{bad}}}",
            f"fragment F on T{{a}} mutation{{{bad}}}",
            f'query A($x:I={{a:"}}"}}){{a}} mutation B{{{bad}}}',
            f'{{a(b:"\\"")}} mutation{{{bad}}} {{a(b:"")}}',
            f"mutation @d(a:{{b:1}}) {{{bad}}}",
            f"mutation{{...F}} fragment F on Mutation{{{bad}}}",
            f"mutation{{...on Mutation{{{bad}}}}}",
            # Read differently by parsers that don't end comments at a CR.
            f'{{a}} # \r """ \n mutation{{{bad}}} # \r """',
            f"{{a}} # x\rmutation{{{bad}}}",
            f'{{a(b:""" \\""" """)}} mutation{{{bad}}}',
        ):
            self.assertIsNotNone(self.graphql(gql(q)), q)

    def test_json_escapes_and_padding(self):
        escaped = rb'{"query":"mutation{merg\u0065PullRequest(input:{}){x}}"}'
        self.assertIn("mergePullRequest", self.graphql(escaped))
        padded = gql("#" + "x" * 70_000 + "\nmutation{mergePullRequest(input:{}){x}}")
        self.assertIn("mergePullRequest", self.graphql(padded))
        before = b'{"variables":{"x":"' + b"x" * 70_000 + b'"},"query":"mutation{updateRef{x}}"}'
        self.assertIn("updateRef", self.graphql(before))

    def test_too_large_refused(self):
        self.assertIn("too large", self.graphql(gql("{a}", variables={"x": "x" * guard.MAX_GRAPHQL_BODY})))

    def test_unreadable_refused(self):
        for body in (None, b"", b"x", b"[]", b'[{"query":"{a}"}]', b"{}", b'{"query":1}',
                     b'{"query":"{a}","query":"mutation{updateRef}"}',
                     b'{"query":"{a}","extensions":{}}', b'{"id":"abc"}',
                     '{"query":"{a}"}'.encode("utf-16"), b'{"query":"\xff"}',
                     b'{"query":"{a}","variables":' + b"[" * 100_000 + b"]" * 100_000 + b"}",
                     *(gql(q) for q in ("", " # x", "{a", "{a)}", "a}", "}", "type T{a:B}", "mutation",
                                        "mutation{", "mutation{1}", "query{a(b:\"x)}", "{a}\ufeff",
                                        "{a(b:\"\\x\")}", "{a}\x00", "fragment F{a}", "{a};"))):
            self.assertIsNotNone(self.graphql(body), (body or b"")[:60])

    def test_transport_tricks_refused(self):
        q = gql("{viewer{login}}")
        self.assertIsNone(self.graphql(q, {"content-type": "application/json"}))
        for headers in ({}, {"content-type": "application/x-www-form-urlencoded"},
                        {"content-type": "application/graphql"},
                        {"content-type": "application/json; charset=utf-16"},
                        {"content-type": "application/json, application/x-www-form-urlencoded"},
                        {**JSON, "content-encoding": "gzip"}):
            self.assertIsNotNone(self.graphql(q, headers), headers)
        self.assertIsNotNone(self.graphql(q, path="/graphql?query=mutation{updateRef}"))
        self.assertIsNotNone(self.graphql(b"", path="/graphql?query=mutation{updateRef}", method="GET"))
        self.assertIsNotNone(self.graphql(q, method="PUT"))


if __name__ == "__main__":
    unittest.main()
