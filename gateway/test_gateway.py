"""Unit tests for the gateway addon. Run inside the gateway image:

    podman run --rm --entrypoint python3 localhost/boopernet-wb-gateway:latest \
        -m unittest -v test_gateway
"""

import asyncio
import base64
import json
import logging
import os
import tempfile
import time
import unittest

from mitmproxy.test import taddons, tflow

import gateway as gw

PH = "wb-placeholder-github"
REAL = "ghs_realtoken123"


def write_policy(path, **overrides):
    policy = {
        "workbench": "t",
        "mode": "enforce",
        "allow": ["api.anthropic.com", "*.npmjs.org"],
        "secrets": [{
            "name": "github",
            "placeholder": PH,
            "hosts": ["github.com", "api.github.com"],
            "source": {"type": "file", "path": path + ".secret"},
            "repos": ["BooperNet/hello"],
            "deny": [
                {"method": "DELETE"},
                {"path": r"/repos/[^/]+/[^/]+/actions/secrets(/.*)?"},
                {"method": "PUT", "path": r"/repos/[^/]+/[^/]+/pulls/\d+/merge"},
                {"path": "/graphql", "body": "mergePullRequest|enablePullRequestAutoMerge"},
                {"path": r"/[^/]+/[^/]+?(\.git)?/git-receive-pack",
                 "body": r"refs/heads/(main|master)(\x00|\n|$)", "why": "push to main"},
            ],
        }],
    }
    policy.update(overrides)
    with open(path, "w") as f:
        json.dump(policy, f)
    with open(path + ".secret", "w") as f:
        f.write(REAL + "\n")


class Base(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.policy = os.path.join(self.dir.name, "policy.json")
        self.log = os.path.join(self.dir.name, "egress.jsonl")
        write_policy(self.policy)
        self.addon = gw.Gateway()
        self.tctx = taddons.context(self.addon)
        self.tctx.__enter__()
        self.seed = os.path.join(self.dir.name, "seed.json")
        self.tctx.configure(self.addon, gateway_policy=self.policy,
                            gateway_policy_seed=self.seed, gateway_log=self.log)

    async def asyncTearDown(self):
        self.tctx.__exit__(None, None, None)
        # Each Master adds a root log handler bound to its (soon closed) loop.
        root = logging.getLogger()
        for h in list(root.handlers):
            if type(h).__module__ == "mitmproxy.log":
                root.removeHandler(h)
        self.dir.cleanup()

    def connect(self, host, port=443):
        f = tflow.tflow()
        f.request.method = "CONNECT"
        f.request.host, f.request.port = host, port
        self.addon.http_connect(f)
        return f

    async def https(self, host, path="/", method="GET", auth=None, body=b""):
        f = tflow.tflow(resp=False)
        f.request.scheme, f.request.host, f.request.port = "https", host, 443
        f.request.method, f.request.path = method, path
        f.request.content = body
        f.request.headers["host"] = host
        if auth:
            f.request.headers["authorization"] = auth
        await self.addon.request(f)
        return f

    def log_entries(self):
        with open(self.log) as f:
            return [json.loads(line) for line in f]


class HostMatching(unittest.TestCase):
    def test_wildcards(self):
        self.assertTrue(gw.host_matches("registry.npmjs.org", "*.npmjs.org"))
        self.assertFalse(gw.host_matches("npmjs.org", "*.npmjs.org"))
        self.assertFalse(gw.host_matches("evilnpmjs.org", "*.npmjs.org"))
        self.assertTrue(gw.host_matches("GitHub.com.", "github.com"))

    def test_repo_extraction(self):
        self.assertEqual(gw.github_repo_of("github.com", "/BooperNet/hello.git/info/refs?service=x"),
                         "booper net/hello".replace(" ", ""))
        self.assertEqual(gw.github_repo_of("api.github.com", "/repos/a/b/pulls"), "a/b")
        self.assertIsNone(gw.github_repo_of("api.github.com", "/graphql"))
        self.assertIsNone(gw.github_repo_of("github.com", "/login"))

    def test_basic_auth_replacement(self):
        value = "Basic " + base64.b64encode(f"x-access-token:{PH}".encode()).decode()
        out = gw.replace_placeholder(value, PH, REAL)
        self.assertEqual(base64.b64decode(out.split()[1]).decode(), f"x-access-token:{REAL}")
        self.assertIsNone(gw.replace_placeholder("Basic !!!", PH, REAL))
        self.assertEqual(gw.replace_placeholder(f"token {PH}", PH, REAL), f"token {REAL}")


class Connect(Base):
    def test_allowed_passthrough(self):
        f = self.connect("api.anthropic.com")
        self.assertIsNone(f.response)
        self.assertEqual(self.log_entries()[-1]["action"], "passthrough")

    def test_wildcard_allowed(self):
        self.assertIsNone(self.connect("registry.npmjs.org").response)

    def test_denied_host(self):
        f = self.connect("example.com")
        self.assertEqual(f.response.status_code, 403)

    def test_denied_port(self):
        f = self.connect("github.com", 22)
        self.assertEqual(f.response.status_code, 403)

    def test_ip_literal_denied(self):
        self.assertEqual(self.connect("140.82.112.3").response.status_code, 403)

    def test_bound_host_intercepted(self):
        f = self.connect("api.github.com")
        self.assertIsNone(f.response)
        self.assertEqual(self.log_entries()[-1]["action"], "intercept")

    def test_log_mode_allows_everything(self):
        write_policy(self.policy, mode="log")
        self.addon.reload(force=True)
        self.assertIsNone(self.connect("example.com", 8443).response)

    async def test_live_reload(self):
        self.assertEqual(self.connect("example.com").response.status_code, 403)
        time.sleep(0.01)
        write_policy(self.policy, allow=["example.com"])
        os.utime(self.policy, (time.time() + 5, time.time() + 5))
        self.addon.reload(force=True)
        self.assertIsNone(self.connect("example.com").response)

    async def test_same_second_rewrite_detected(self):
        write_policy(self.policy, allow=["example.com"])
        os.utime(self.policy, (1000, 1000))
        self.addon.reload(force=True)
        write_policy(self.policy, allow=["example.net"])
        os.utime(self.policy, (1000, 1000))
        self.addon.reload(force=True)
        self.assertIsNone(self.connect("example.net").response)
        self.assertEqual(self.connect("example.com").response.status_code, 403)

    async def test_seed_used_until_live_exists(self):
        os.rename(self.policy, self.seed)
        write_policy(self.seed, allow=["seed.example"])
        self.addon.reload(force=True)
        self.assertIsNone(self.connect("seed.example").response)
        write_policy(self.policy, allow=["live.example"])
        self.addon.reload(force=True)
        self.assertIsNone(self.connect("live.example").response)
        self.assertEqual(self.connect("seed.example").response.status_code, 403)

    async def test_missing_policy_keeps_previous(self):
        os.rename(self.policy, self.policy + ".gone")
        self.addon.reload(force=True)
        self.assertIsNone(self.connect("api.anthropic.com").response)

    async def test_invalid_policy_keeps_previous(self):
        with open(self.policy, "w") as f:
            f.write("{not json")
        os.utime(self.policy, (time.time() + 5, time.time() + 5))
        self.addon.reload(force=True)
        self.assertIsNone(self.connect("api.anthropic.com").response)


class Inject(Base):
    async def test_token_injected(self):
        f = await self.https("api.github.com", "/repos/BooperNet/hello/pulls", "POST", f"token {PH}")
        self.assertIsNone(f.response)
        self.assertEqual(f.request.headers["authorization"], f"token {REAL}")
        entry = self.log_entries()[-1]
        self.assertEqual(entry["action"], "inject")
        self.assertNotIn(REAL, json.dumps(self.log_entries()))

    async def test_graphql_injected(self):
        f = await self.https("api.github.com", "/graphql", "POST", f"bearer {PH}")
        self.assertEqual(f.request.headers["authorization"], f"bearer {REAL}")

    async def test_git_basic_injected(self):
        auth = "Basic " + base64.b64encode(f"x-access-token:{PH}".encode()).decode()
        f = await self.https("github.com", "/BooperNet/hello.git/git-receive-pack", "POST", auth)
        decoded = base64.b64decode(f.request.headers["authorization"].split()[1]).decode()
        self.assertEqual(decoded, f"x-access-token:{REAL}")

    async def test_other_repo_refused(self):
        f = await self.https("api.github.com", "/repos/BooperNet/infra/pulls", "POST", f"token {PH}")
        self.assertEqual(f.response.status_code, 403)
        self.assertEqual(f.request.headers["authorization"], f"token {PH}")

    async def test_no_placeholder_untouched(self):
        f = await self.https("api.github.com", "/zen")
        self.assertIsNone(f.response)
        self.assertNotIn("authorization", f.request.headers)

    async def test_delete_denied(self):
        f = await self.https("api.github.com", "/repos/BooperNet/hello", "DELETE", f"token {PH}")
        self.assertEqual(f.response.status_code, 403)

    async def test_path_rule(self):
        f = await self.https("api.github.com", "/repos/BooperNet/hello/actions/secrets", "GET", f"token {PH}")
        self.assertEqual(f.response.status_code, 403)

    async def test_merge_denied(self):
        f = await self.https("api.github.com", "/repos/BooperNet/hello/pulls/3/merge", "PUT", f"token {PH}")
        self.assertEqual(f.response.status_code, 403)

    async def test_graphql_merge_denied(self):
        q = b'{"query":"mutation { mergePullRequest(input:{pullRequestId:\\"x\\"}) { clientMutationId } }"}'
        f = await self.https("api.github.com", "/graphql", "POST", f"bearer {PH}", q)
        self.assertEqual(f.response.status_code, 403)

    async def test_graphql_create_pr_allowed(self):
        q = b'{"query":"mutation { createPullRequest(input:{}) { clientMutationId } }"}'
        f = await self.https("api.github.com", "/graphql", "POST", f"bearer {PH}", q)
        self.assertIsNone(f.response)

    async def test_push_to_main_denied(self):
        auth = "Basic " + base64.b64encode(f"x-access-token:{PH}".encode()).decode()
        cmd = b"0094" + b"a" * 40 + b" " + b"b" * 40 + b" refs/heads/main\x00 report-status side-band-64k\n0000PACK"
        f = await self.https("github.com", "/BooperNet/hello.git/git-receive-pack", "POST", auth, cmd)
        self.assertEqual(f.response.status_code, 403)
        self.assertIn(b"push to main", f.response.content)

    async def test_push_to_branch_allowed(self):
        auth = "Basic " + base64.b64encode(f"x-access-token:{PH}".encode()).decode()
        cmd = b"0094" + b"0" * 40 + b" " + b"b" * 40 + b" refs/heads/main-fix\x00 report-status\n0000PACK"
        f = await self.https("github.com", "/BooperNet/hello.git/git-receive-pack", "POST", auth, cmd)
        self.assertIsNone(f.response)

    async def test_streamed_body_fails_closed(self):
        f = tflow.tflow(resp=False)
        f.request.scheme, f.request.host, f.request.port = "https", "api.github.com", 443
        f.request.method, f.request.path = "POST", "/graphql"
        f.request.headers["host"] = "api.github.com"
        f.request.headers["authorization"] = f"bearer {PH}"
        f.request.stream = True
        await self.addon.request(f)
        self.assertEqual(f.response.status_code, 403)

    async def test_host_header_mismatch(self):
        f = tflow.tflow(resp=False)
        f.request.scheme, f.request.host, f.request.port = "https", "api.github.com", 443
        f.request.headers["host"] = "evil.example"
        f.request.headers["authorization"] = f"token {PH}"
        await self.addon.request(f)
        self.assertEqual(f.response.status_code, 421)

    async def test_missing_secret_is_503(self):
        os.remove(self.policy + ".secret")
        f = await self.https("api.github.com", "/user", "GET", f"token {PH}")
        self.assertEqual(f.response.status_code, 503)

    async def test_response_scrubbed(self):
        f = await self.https("api.github.com", "/user", "GET", f"token {PH}")
        f.response = gw.http.Response.make(200, f"echo {REAL}".encode(), {"X-Echo": REAL})
        self.addon.response(f)
        self.assertNotIn(REAL, f.response.get_text())
        self.assertEqual(f.response.headers["X-Echo"], PH)


class PlainHttp(Base):
    async def test_plain_http_denied_and_never_injected(self):
        f = tflow.tflow(resp=False)
        f.request.scheme, f.request.host, f.request.port = "http", "example.com", 80
        await self.addon.request(f)
        self.assertEqual(f.response.status_code, 403)

    async def test_plain_http_to_bound_host_not_injected(self):
        f = tflow.tflow(resp=False)
        f.request.scheme, f.request.host, f.request.port = "http", "github.com", 80
        f.request.headers["authorization"] = f"token {PH}"
        await self.addon.request(f)
        self.assertEqual(f.request.headers["authorization"], f"token {PH}")


class FakeApp(gw.GitHubAppSource):
    """Mints fake per-group tokens: tok-<first repo>."""

    def _mint(self, group):
        return f"ghs_tok_{group['repositories'][0]}", time.time() + 3000


def multi_policy(path):
    policy = {
        "workbench": "t", "mode": "enforce", "allow": [],
        "secrets": [
            {"name": "github", "placeholder": PH, "hosts": ["github.com", "api.github.com"],
             "source": {"type": "github_app", "app_id": "1", "installation_id": "2",
                        "key_path": "/nonexistent",
                        "groups": [
                            {"repositories": ["hello"], "permissions": {"contents": "write"}},
                            {"repositories": ["docs"], "permissions": {"issues": "read"}}]},
             "repos": ["booper/hello", "booper/docs"], "deny": []},
            {"name": "cloudflare-api", "placeholder": "wb-placeholder-cloudflare-api",
             "hosts": ["api.cloudflare.com"], "header": "X-Auth-Key",
             "source": {"type": "file", "path": path + ".cf"}},
            {"name": "sentry", "placeholder": "wb-placeholder-sentry",
             "hosts": ["*.sentry.io"], "source": {"type": "file", "path": path + ".sentry"}},
        ],
    }
    with open(path, "w") as f:
        json.dump(policy, f)
    for ext, val in ((".cf", "cf-real"), (".sentry", "sentry-real")):
        with open(path + ext, "w") as f:
            f.write(val)


class Multi(Base):
    async def asyncSetUp(self):
        await super().asyncSetUp()
        multi_policy(self.policy)
        self.addon.reload(force=True)
        gh = self.addon.policy.secrets[0]
        src = gh.source
        gh.source = FakeApp(src.app_id, src.installation_id, src.key_path, src.groups)
        self.resolved = []

        def resolve(tok, node):
            self.resolved.append((tok, node))
            table = {"ghs_tok_docs": {"I_kwDOdocs0001": "booper/docs"},
                     "ghs_tok_hello": {"PR_kwDOhello01": "booper/hello",
                                       "R_kgDOinfra001": None}}
            return table.get(tok, {}).get(node)

        self.addon.resolve_node = resolve

    async def test_rest_picks_group_token(self):
        f = await self.https("api.github.com", "/repos/booper/docs/issues", "GET", f"token {PH}")
        self.assertEqual(f.request.headers["authorization"], "token ghs_tok_docs")
        f = await self.https("api.github.com", "/repos/booper/hello/pulls", "POST", f"token {PH}")
        self.assertEqual(f.request.headers["authorization"], "token ghs_tok_hello")

    async def test_git_picks_group_token(self):
        auth = "Basic " + base64.b64encode(f"x-access-token:{PH}".encode()).decode()
        f = await self.https("github.com", "/booper/docs.git/info/refs", "GET", auth)
        decoded = base64.b64decode(f.request.headers["authorization"].split()[1]).decode()
        self.assertEqual(decoded, "x-access-token:ghs_tok_docs")

    async def test_graphql_variables_pick_group(self):
        q = json.dumps({"query": "query($owner:String!,$name:String!){repository(owner:$owner,name:$name){id}}",
                        "variables": {"owner": "booper", "name": "docs"}}).encode()
        f = await self.https("api.github.com", "/graphql", "POST", f"bearer {PH}", q)
        self.assertEqual(f.request.headers["authorization"], "bearer ghs_tok_docs")

    async def test_graphql_literal_outside_denied(self):
        q = json.dumps({"query": 'query{repository(owner:"booper",name:"infra"){id}}'}).encode()
        f = await self.https("api.github.com", "/graphql", "POST", f"bearer {PH}", q)
        self.assertEqual(f.response.status_code, 403)

    async def test_graphql_node_id_resolved(self):
        q = json.dumps({"query": "mutation($id:ID!){addComment(input:{subjectId:$id,body:\"x\"}){clientMutationId}}",
                        "variables": {"id": "I_kwDOdocs0001"}}).encode()
        f = await self.https("api.github.com", "/graphql", "POST", f"bearer {PH}", q)
        self.assertEqual(f.request.headers["authorization"], "bearer ghs_tok_docs")
        # Cached: a second request resolves nothing new.
        n = len(self.resolved)
        await self.https("api.github.com", "/graphql", "POST", f"bearer {PH}", q)
        self.assertEqual(len(self.resolved), n)

    async def test_graphql_spanning_groups_denied(self):
        q = json.dumps({"query": "mutation{x}", "variables": {"a": "I_kwDOdocs0001", "b": "PR_kwDOhello01"}}).encode()
        f = await self.https("api.github.com", "/graphql", "POST", f"bearer {PH}", q)
        self.assertEqual(f.response.status_code, 403)
        self.assertIn(b"different permissions", f.response.content)

    async def test_graphql_unnamed_uses_first_group(self):
        q = json.dumps({"query": "query{viewer{login}}"}).encode()
        f = await self.https("api.github.com", "/graphql", "POST", f"bearer {PH}", q)
        self.assertEqual(f.request.headers["authorization"], "bearer ghs_tok_hello")

    async def test_custom_header_injected(self):
        f = tflow.tflow(resp=False)
        f.request.scheme, f.request.host, f.request.port = "https", "api.cloudflare.com", 443
        f.request.headers["host"] = "api.cloudflare.com"
        f.request.headers["x-auth-key"] = "wb-placeholder-cloudflare-api"
        await self.addon.request(f)
        self.assertEqual(f.request.headers["x-auth-key"], "cf-real")

    async def test_placeholder_in_other_header_ignored(self):
        f = await self.https("api.cloudflare.com", "/", "GET", "Bearer wb-placeholder-cloudflare-api")
        self.assertEqual(f.request.headers["authorization"], "Bearer wb-placeholder-cloudflare-api")

    async def test_wrong_host_not_injected(self):
        # The sentry placeholder sent to GitHub: not GitHub's placeholder, so untouched.
        f = await self.https("api.github.com", "/user", "GET", "Bearer wb-placeholder-sentry")
        self.assertEqual(f.request.headers["authorization"], "Bearer wb-placeholder-sentry")

    async def test_wildcard_credential_injected(self):
        f = await self.https("o1.ingest.sentry.io", "/api", "POST", "Bearer wb-placeholder-sentry")
        self.assertEqual(f.request.headers["authorization"], "Bearer sentry-real")

    def test_duplicate_placeholders_rejected(self):
        with self.assertRaises(ValueError):
            gw.Policy.from_dict({"secrets": [
                {"name": "a", "placeholder": "wb-placeholder-x", "hosts": ["a.com"], "source": {"type": "file", "path": "/x"}},
                {"name": "b", "placeholder": "wb-placeholder-x", "hosts": ["b.com"], "source": {"type": "file", "path": "/x"}}]})

    def test_host_header_target_rejected(self):
        with self.assertRaises(ValueError):
            gw.Policy.from_dict({"secrets": [{"name": "a", "placeholder": "wb-placeholder-x", "hosts": ["a.com"],
                                              "header": "Host", "source": {"type": "file", "path": "/x"}}]})

    def test_graphql_targets(self):
        repos, nodes = gw.graphql_targets(json.dumps({
            "query": 'query{repository(name:"b", owner:"A"){id} node(id:"PR_kwDOabcdefgh"){id}}',
            "variables": {"input": {"repositoryId": "R_kgDOxyz12345", "title": "Fix_it_now_please"}}}).encode())
        self.assertEqual(repos, {"a/b"})
        self.assertEqual(nodes, {"PR_kwDOabcdefgh", "R_kgDOxyz12345"})


class AppJwt(unittest.TestCase):
    def test_jwt_signature_verifies(self):
        from cryptography.hazmat.primitives import hashes, serialization
        from cryptography.hazmat.primitives.asymmetric import padding, rsa

        key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        pem = key.private_bytes(serialization.Encoding.PEM,
                                serialization.PrivateFormat.PKCS8,
                                serialization.NoEncryption())
        token = gw.github_app_jwt("123", pem, now=1_000_000)
        header, payload, sig = token.split(".")
        pad = lambda s: s + "=" * (-len(s) % 4)  # noqa: E731
        claims = json.loads(base64.urlsafe_b64decode(pad(payload)))
        self.assertEqual(claims, {"iat": 999_940, "exp": 1_000_540, "iss": "123"})
        key.public_key().verify(base64.urlsafe_b64decode(pad(sig)),
                                f"{header}.{payload}".encode(),
                                padding.PKCS1v15(), hashes.SHA256())


if __name__ == "__main__":
    unittest.main()
