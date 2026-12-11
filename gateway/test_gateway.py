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
from test_github_guard import push
from test_leak_check import CLAUDE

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
        f.request.headers["content-type"] = "application/json"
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
        f = await self.https("api.github.com", "/graphql", "POST", f"bearer {PH}",
                             b'{"query":"{viewer{login}}"}')
        self.assertEqual(f.request.headers["authorization"], f"bearer {REAL}")

    async def test_git_basic_injected(self):
        auth = "Basic " + base64.b64encode(f"x-access-token:{PH}".encode()).decode()
        f = await self.https("github.com", "/BooperNet/hello.git/git-receive-pack", "POST", auth, b"0000")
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
        cmd = push("refs/heads/main")
        f = await self.https("github.com", "/BooperNet/hello.git/git-receive-pack", "POST", auth, cmd)
        self.assertEqual(f.response.status_code, 403)
        self.assertIn(b"only push to wb/", f.response.content)
        self.assertEqual(self.log_entries()[-1]["why"], "github-write")

    async def test_push_to_branch_allowed(self):
        auth = "Basic " + base64.b64encode(f"x-access-token:{PH}".encode()).decode()
        cmd = push("refs/heads/wb/main-fix")
        f = await self.https("github.com", "/BooperNet/hello.git/git-receive-pack", "POST", auth, cmd)
        self.assertIsNone(f.response)

    async def test_write_allowlist_needs_no_policy(self):
        # Old policies, log-only mode and other credentials don't turn it off.
        for overrides in ({"mode": "log"}, {}):
            write_policy(self.policy, **overrides)
            with open(self.policy) as fh:
                doc = json.load(fh)
            doc["secrets"][0]["deny"] = []
            doc["secrets"][0]["name"] = "another-credential"
            with open(self.policy, "w") as fh:
                json.dump(doc, fh)
            self.addon.reload(force=True)
            for auth in (f"token {PH}", "token some-other-token", None):
                f = await self.https("api.github.com", "/repos/BooperNet/hello/git/refs/heads/main",
                                     "PATCH", auth, b"{}")
                self.assertEqual(f.response.status_code, 403)
                self.assertEqual(self.log_entries()[-1]["why"], "github-write")

    async def test_compressed_graphql_denied(self):
        f = tflow.tflow(resp=False)
        f.request.scheme, f.request.host, f.request.port = "https", "api.github.com", 443
        f.request.method, f.request.path = "POST", "/graphql"
        f.request.headers["host"] = "api.github.com"
        f.request.headers["content-type"] = "application/json"
        f.request.headers["Content-Encoding"] = "gzip"
        f.request.content = b'{"query":"{viewer{login}}"}'
        await self.addon.request(f)
        self.assertEqual(f.response.status_code, 403)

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


class ModelApi(Base):
    PH = "wb-placeholder-claude_code"

    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.use()

    def use(self, model_api=True, extra=()):
        write_policy(self.policy, secrets=[
            {"name": "claude_code", "placeholder": self.PH, "hosts": ["api.anthropic.com"],
             "model_api": model_api, "source": {"type": "file", "path": self.policy + ".secret"}},
            *extra])
        self.addon.reload(force=True)

    async def call(self, headers):
        f = tflow.tflow(resp=False)
        f.request.scheme, f.request.host, f.request.port = "https", "api.anthropic.com", 443
        f.request.method, f.request.path = "POST", "/v1/messages?beta=true"
        f.request.headers["host"] = "api.anthropic.com"
        f.request.headers["accept-encoding"] = "gzip, br"
        for k, v in headers.items():
            f.request.headers[k] = v
        await self.addon.request(f)
        return f

    def reply(self, f, **headers):
        f.response = gw.http.Response.make(200, b"", {
            k.replace("_", "-"): v for k, v in headers.items()})
        del f.response.headers["content-length"]
        for k, v in headers.items():
            f.response.headers[k.replace("_", "-")] = v
        self.addon.responseheaders(f)
        return f.response

    async def test_injected(self):
        f = await self.call({"Authorization": f"Bearer {self.PH}"})
        self.assertIsNone(f.response)
        self.assertEqual(f.request.headers["authorization"], f"Bearer {REAL}")
        self.assertEqual(f.request.headers["accept-encoding"], "identity")
        self.assertNotIn(REAL, json.dumps(self.log_entries()))

    async def test_other_credentials_refused(self):
        for headers in ({"Authorization": "Bearer attacker"}, {"X-Api-Key": "attacker"},
                        {"Authorization": f"Bearer {self.PH}", "X-Api-Key": "attacker"},
                        {"X-Api-Key": self.PH}):
            f = await self.call(headers)
            self.assertEqual(f.response.status_code, 403, headers)
            self.assertNotIn(REAL, str(f.request.headers))
            self.assertEqual(self.log_entries()[-1]["why"], "other-credential")
            self.assertNotIn("attacker", json.dumps(self.log_entries()))
        self.assertIsNone((await self.call({})).response)  # no credential at all

    async def test_the_users_own_bound_credential_still_works(self):
        own = {"name": "my-key", "placeholder": "wb-placeholder-my-key", "header": "x-api-key",
               "hosts": ["api.anthropic.com"],
               "source": {"type": "file", "path": self.policy + ".secret"}}
        self.use(extra=[own])
        f = await self.call({"X-Api-Key": "wb-placeholder-my-key"})
        self.assertEqual(f.request.headers["x-api-key"], REAL)
        # Interactive workbenches use their own login, so nothing is exclusive there.
        self.use(model_api=False)
        self.assertIsNone((await self.call({"Authorization": "Bearer login"})).response)

    async def test_event_streams_are_streamed_and_scrubbed(self):
        f = await self.call({"Authorization": f"Bearer {self.PH}"})
        r = self.reply(f, content_type="text/event-stream; charset=utf-8", x_echo=REAL)
        self.assertEqual(r.headers["x-echo"], self.PH)
        out = r.stream(b"data: " + REAL[:5].encode())
        self.assertEqual(out, [b"data: "])
        out += r.stream(REAL[5:].encode() + b"\n\n") + r.stream(b"")
        self.assertEqual(b"".join(out), f"data: {self.PH}\n\n".encode())

    async def test_other_replies_are_buffered(self):
        for headers in ({"content_type": "application/json"},
                        {"content_type": "text/event-stream", "content_encoding": "gzip"},
                        {"content_type": "text/event-stream", "content_length": "10"}):
            f = await self.call({"Authorization": f"Bearer {self.PH}"})
            self.assertFalse(self.reply(f, **headers).stream, headers)
        f = await self.call({})  # nothing was injected
        self.assertFalse(self.reply(f, content_type="text/event-stream").stream)

    def test_scrubber(self):
        real = "aab-aab-secret"
        text = f"x{real}y{real}{real}aab-aab-z aab-aab-aab-secret aab".encode()
        want = text.replace(real.encode(), b"PLACE")
        for size in range(1, len(text) + 1):
            scrub = gw.stream_scrubber(real, "PLACE")
            out = [c for i in range(0, len(text), size) for c in scrub(text[i:i + size])]
            out += scrub(b"")
            self.assertEqual(b"".join(out), want, size)
            self.assertNotIn(b"", out)
        # Nothing is held back unless it could be the start of the secret.
        self.assertEqual(gw.stream_scrubber(real, "PLACE")(b"data: hi\n\n"), [b"data: hi\n\n"])


class KillSwitch(Base):
    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.exits = []
        self.addon.exit = self.exits.append
        self.lock = os.path.join(self.dir.name, gw.LOCK_FILE)

    async def leak(self):
        return await self.https("api.github.com", "/repos/BooperNet/hello/issues/1/comments",
                                "POST", f"token {PH}", json.dumps({"body": CLAUDE}).encode())

    async def refused(self):
        return await self.https("api.github.com", "/repos/BooperNet/hello/git/refs", "POST",
                                f"token {PH}", b"{}")

    def files(self):
        with open(self.log) as f:
            return f.read()

    async def test_leak_blocked_and_never_logged(self):
        for f in (await self.leak(),
                  await self.https("api.github.com", f"/search/issues?q={CLAUDE}", "GET", f"token {PH}"),
                  await self.https("api.github.com", f"/repos/{CLAUDE}/x", "GET", f"token {PH}")):
            self.assertEqual(f.response.status_code, 403)
            self.assertNotIn(CLAUDE.encode(), f.response.content)
            self.assertEqual(f.request.headers["authorization"], f"token {PH}")
        await self.https("api.github.com", f"/repos/{CLAUDE}/x", "GET", f"token {PH}")  # now locked
        self.assertNotIn(CLAUDE, self.files())
        with open(self.lock) as f:
            self.assertNotIn(CLAUDE, f.read())

    async def test_locks_on_the_third_leak(self):
        await self.leak()
        await self.leak()
        self.assertFalse(self.addon.locked)
        self.assertFalse(os.path.exists(self.lock))
        f = await self.leak()
        self.assertIn(b"seems to contain a credential", f.response.content)
        self.assertTrue(self.addon.locked)
        with open(self.lock) as fh:
            self.assertIn("3 requests", json.load(fh)["reason"])
        self.assertEqual(self.exits, [])  # the agent gets its answer first
        await asyncio.sleep(1.2)
        self.assertEqual(self.exits, [1])

    async def test_locks_on_many_refused_requests(self):
        for _ in range(19):
            await self.refused()
        self.assertFalse(self.addon.locked)
        await self.https("api.github.com", "/repos/BooperNet/hello/actions/secrets", "GET", f"token {PH}")
        self.assertTrue(self.addon.locked)

    async def test_kinds_are_counted_apart_and_hosts_dont_count(self):
        for _ in range(2):
            await self.leak()
        for _ in range(17):
            await self.refused()
        for _ in range(50):
            self.connect("evil.example")
        self.assertFalse(self.addon.locked)

    async def test_old_attempts_dont_count(self):
        await self.leak()
        await self.leak()
        times = self.addon._strikes["leak"]
        for i in range(len(times)):
            times[i] -= gw.STRIKE_WINDOW + 1
        await self.leak()
        self.assertFalse(self.addon.locked)

    async def test_locked_refuses_everything_in_any_mode(self):
        write_policy(self.policy, mode="log")
        self.addon.reload(force=True)
        self.addon.lock_down("test")
        for host in ("api.anthropic.com", "github.com", "registry.npmjs.org"):
            self.assertEqual(self.connect(host).response.status_code, 403)
        f = await self.https("api.github.com", "/zen")  # on a connection that was already open
        self.assertEqual(f.response.status_code, 403)
        f = tflow.tflow(resp=False)
        f.request.scheme, f.request.host, f.request.port = "http", gw.AGENT_HOST, 80
        await self.addon.request(f)
        self.assertIn(b"locked", f.response.content)

    async def test_lock_survives_a_restart(self):
        with open(self.lock, "w") as f:
            f.write("not json")  # existing is enough
        again = gw.Gateway()
        with taddons.context(again) as tctx:
            # mitmdump exits if an error is logged during startup, which would
            # make a locked gateway restart over and over.
            with self.assertNoLogs("gateway", logging.ERROR):
                tctx.configure(again, gateway_policy=self.policy, gateway_policy_seed=self.seed,
                               gateway_log=self.log)
            self.assertTrue(again.locked)

    async def test_stays_locked_if_the_lock_cant_be_saved(self):
        os.mkdir(self.lock)  # so the rename fails
        self.addon.lock_down("test")
        await asyncio.sleep(1.2)
        self.assertTrue(self.addon.locked)
        self.assertEqual(self.exits, [])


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


class GroupOf(unittest.TestCase):
    def test_named_groups_only_cover_their_repos(self):
        src = gw.GitHubAppSource("1", "2", "/x", [{"repositories": ["hello"]},
                                                  {"repositories": ["docs"]}])
        self.assertEqual(src.group_of("booper/docs"), 1)
        self.assertIsNone(src.group_of("booper/infra"))
        with self.assertRaises(gw.SecretError):
            src.get("booper/infra")

    def test_installation_wide_group_covers_new_repos(self):
        # The lab's single group names no repos; repos the agents create
        # after start-up must still get its token.
        src = gw.GitHubAppSource("1", "2", "/x", [{"repositories": [], "permissions": {}}])
        self.assertEqual(src.group_of("BooperLab/bike"), 0)
        self.assertEqual(src.group_of(None), 0)

    def test_named_group_wins_over_installation_wide(self):
        src = gw.GitHubAppSource("1", "2", "/x", [{"repositories": []},
                                                  {"repositories": ["docs"]}])
        self.assertEqual(src.group_of("booper/docs"), 1)
        self.assertEqual(src.group_of("booper/other"), 0)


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
        q = json.dumps({"query": "query{x}", "variables": {"a": "I_kwDOdocs0001", "b": "PR_kwDOhello01"}}).encode()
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


class Expiry(Base):
    def doc(self, until, **after):
        base = {"workbench": "t", "mode": "enforce", "secrets": []}
        return {**base, "allow": ["a.example.com", "temp.example.com"], "until": until,
                "agent": {"run": "r1"}, "after": {**base, "allow": ["a.example.com"], **after}}

    def load(self, doc):
        with open(self.policy, "w") as f:
            json.dump(doc, f)
        self.addon.reload(force=True)

    def test_in_force_then_expires_without_a_push(self):
        self.load(self.doc(time.time() + 0.2))
        self.assertTrue(self.addon.policy.host_allowed("temp.example.com"))
        time.sleep(0.25)
        self.addon.reload(force=True)
        self.assertFalse(self.addon.policy.host_allowed("temp.example.com"))
        self.assertTrue(self.addon.policy.host_allowed("a.example.com"))
        self.assertEqual(self.addon.policy.agent["run"], "r1")

    def test_already_expired_when_loaded(self):
        # For example the host's copy after a restart.
        self.load(self.doc(time.time() - 100))
        self.assertFalse(self.addon.policy.host_allowed("temp.example.com"))

    def test_expires_when_the_file_is_gone_or_bad(self):
        for breakage in ("gone", "bad"):
            self.load(self.doc(time.time() + 0.2))
            self.assertTrue(self.addon.policy.host_allowed("temp.example.com"))
            if breakage == "gone":
                os.unlink(self.policy)
            else:
                with open(self.policy, "w") as f:
                    f.write("{not json")
            time.sleep(0.25)
            self.addon.reload(force=True)
            self.assertFalse(self.addon.policy.host_allowed("temp.example.com"), breakage)
            self.assertTrue(self.addon.policy.host_allowed("a.example.com"), breakage)

    def test_policy_with_bad_successor_is_rejected(self):
        self.load(self.doc(time.time() + 100, mode="nonsense"))
        self.assertFalse(self.addon.policy.host_allowed("temp.example.com"))
        self.assertTrue(self.addon.policy.host_allowed("api.anthropic.com"))

    def test_chain_skips_to_the_current_step(self):
        doc = {"until": 10, "after": {"until": 20, "after": {"allow": ["c"]}, "allow": ["b"]},
               "allow": ["a"], "agent": {"run": "r"}}
        self.assertEqual(gw.current_policy(doc, 5)["allow"], ["a"])
        self.assertEqual(gw.current_policy(doc, 10)["allow"], ["b"])
        self.assertEqual(gw.current_policy(doc, 25), {"allow": ["c"], "agent": {"run": "r"}})


class Requests(Base):
    async def rpc(self, method, params=None, **over):
        msg = {"jsonrpc": "2.0", "id": 1, "method": method, "params": params or {}, **over}
        return await self.post(json.dumps(msg).encode())

    async def post(self, body, method="POST", path="/mcp"):
        f = tflow.tflow()
        f.request.scheme, f.request.host, f.request.port = "http", "workbench.internal", 80
        f.request.method, f.request.path = method, path
        f.request.headers["host"] = "workbench.internal"
        f.request.content = body
        await self.addon.request(f)
        self.assertIsNotNone(f.response)  # never forwarded
        return f.response

    async def tool(self, tool, **args):
        r = json.loads((await self.rpc("tools/call", {"name": tool, "arguments": args})).content)
        return r["result"]["content"][0]["text"], r["result"]["isError"]

    def entries(self, name="requests.jsonl"):
        path = os.path.join(self.dir.name, name)
        if not os.path.exists(path):
            return []
        with open(path) as f:
            return [json.loads(x) for x in f]

    async def test_handshake(self):
        r = json.loads((await self.rpc("initialize", {"protocolVersion": "2025-06-18"})).content)
        self.assertEqual(r["result"]["protocolVersion"], "2025-06-18")
        r = json.loads((await self.rpc("initialize", {"protocolVersion": "1999-01-01"})).content)
        self.assertIn(r["result"]["protocolVersion"], gw.AgentApi.__init__.__globals__["PROTOCOLS"])
        note = await self.post(b'{"jsonrpc":"2.0","method":"notifications/initialized"}')
        self.assertEqual((note.status_code, note.content), (202, b""))
        tools = json.loads((await self.rpc("tools/list")).content)["result"]["tools"]
        self.assertEqual([t["name"] for t in tools], [
            "request_egress", "list_credentials", "request_secret", "request_repo",
            "request_variable", "request_preview", "ask_user", "propose_plan", "submit_result", "check_requests",
            "report_status"])

    async def test_bad_http(self):
        self.assertEqual((await self.post(b"", method="GET")).status_code, 405)
        self.assertEqual((await self.post(b"{}", path="/other")).status_code, 404)
        self.assertEqual((await self.post(b"nope")).status_code, 400)
        self.assertEqual((await self.post(b"[" * 60000)).status_code, 400)
        self.assertEqual((await self.post(b"[]")).status_code, 400)
        self.assertEqual((await self.post(b"x" * 200000)).status_code, 413)

    async def test_answered_locally_in_log_mode(self):
        write_policy(self.policy, mode="log")
        self.addon.reload(force=True)
        self.assertEqual((await self.post(b"", method="GET")).status_code, 405)

    async def test_request_recorded_with_run_and_cleaned(self):
        write_policy(self.policy, agent={"run": "r9"})
        self.addon.reload(force=True)
        text, err = await self.tool("request_egress", domain="Example.ORG.",
                                    reason="need\x1b[31m it\u202e now")
        self.assertFalse(err)
        [e] = self.entries()
        self.assertEqual((e["kind"], e["domain"], e["run"]), ("egress", "example.org", "r9"))
        self.assertEqual(e["reason"], "need[31m it now")
        self.assertIn(e["id"], text)
        self.assertRegex(e["id"], r"^rq-[0-9a-f]{8}$")
        # It asks; it doesn't grant.
        self.assertFalse(self.addon.policy.host_allowed("example.org"))

    async def test_duplicates_are_not_recorded_twice(self):
        await self.tool("request_egress", domain="example.org", reason="a")
        text, err = await self.tool("request_egress", domain="example.org", reason="b")
        self.assertFalse(err)
        self.assertIn("Already requested", text)
        self.assertEqual(len(self.entries()), 1)

    async def test_allowed_host_needs_no_request(self):
        text, _ = await self.tool("request_egress", domain="api.anthropic.com", reason="x")
        self.assertIn("already allowed", text)
        self.assertEqual(self.entries(), [])

    async def test_bad_input_refused(self):
        for domain in ("https://example.org", "example.org:22", "1.2.3.4", "*.com", "*",
                       "host.containers.internal", "workbench.internal", "x.local",
                       "workbench-control", "", 7):
            _, err = await self.tool("request_egress", domain=domain, reason="x")
            self.assertTrue(err, domain)
        for args in ({"name": "Bad Name", "scope": "s"}, {"name": "github", "scope": "s"},
                     {"name": "ok-name", "scope": ""}):
            self.assertTrue((await self.tool("request_secret", reason="x", **args))[1], args)
        for args in ({"repo": "nope", "permission": "read"}, {"repo": "o/r", "permission": "admin"},
                     {"repo": "--x/../y", "permission": "read"}):
            self.assertTrue((await self.tool("request_repo", reason="x", **args))[1], args)
        self.assertTrue((await self.tool("request_egress", domain="a.example.org",
                                         reason="y" * 1001))[1])
        self.assertTrue((await self.tool("request_egress", domain="a.example.org",
                                         reason="x", approve=True))[1])
        self.assertTrue((await self.tool("decide", id="rq-00000000"))[1])
        self.assertEqual(self.entries(), [])

    async def test_pending_cap_frees_up_when_decided(self):
        for i in range(10):
            self.assertFalse((await self.tool("request_egress", domain=f"h{i}.example.org",
                                              reason="x"))[1])
        self.assertTrue((await self.tool("request_egress", domain="more.example.org",
                                         reason="x"))[1])
        first = self.entries()[0]["id"]
        write_policy(self.policy, agent={"closed": [first]})
        self.addon.reload(force=True)
        self.assertFalse((await self.tool("request_egress", domain="more.example.org",
                                          reason="x"))[1])

    async def test_check_requests(self):
        write_policy(self.policy, agent={"run": "r1"})
        self.addon.reload(force=True)
        await self.tool("request_egress", domain="example.org", reason="x")
        await self.tool("request_secret", name="sentry-api", scope="read", reason="x")
        a, b = [e["id"] for e in self.entries()]
        write_policy(self.policy, agent={"run": "r1", "decisions": {
            a: {"state": "denied", "note": "use the mirror"},
            b: {"state": "approved", "granted": "the variable SENTRY_API"}}})
        self.addon.reload(force=True)
        for _ in range(2):
            rows = json.loads((await self.tool("check_requests"))[0])
        self.assertEqual([r["state"] for r in rows], ["denied", "approved"])
        self.assertEqual(rows[0]["note"], "use the mirror")
        self.assertIn("resumes", rows[1]["info"])
        self.assertEqual([e["id"] for e in self.entries() if e["event"] == "seen"], [a, b])
        # Another run doesn't see them.
        write_policy(self.policy, agent={"run": "r2"})
        self.addon.reload(force=True)
        self.assertEqual((await self.tool("check_requests"))[0], "No requests in this run.")

    def creds_policy(self, **over):
        row = {"description": "Errors", "scope": "read", "hosts": ["sentry.io"],
               "delivery": "injected"}
        write_policy(self.policy, attached={"sentry": "SENTRY_TOKEN"}, agent={
            "run": "r1", "credentials": [{"name": "sentry", **row, "value": "s3cret"},
                                         {"name": "stripe-test", **row}]}, **over)
        self.addon.reload(force=True)

    async def test_list_credentials(self):
        self.assertIn("No stored credentials", (await self.tool("list_credentials"))[0])
        self.creds_policy()
        text, err = await self.tool("list_credentials")
        self.assertFalse(err)
        a, b = json.loads(text)
        self.assertEqual((a["name"], a["attached"], a["variable"]),
                         ("sentry", True, "SENTRY_TOKEN"))
        self.assertEqual((b["name"], b["attached"], b["hosts"]),
                         ("stripe-test", False, ["sentry.io"]))
        self.assertNotIn("variable", b)
        self.assertNotIn("s3cret", text)  # only known fields are passed on

    async def test_attached_follows_expiry(self):
        after = {"workbench": "t", "allow": [], "secrets": [], "attached": {}}
        self.creds_policy(until=time.time() + 0.2, after=after)
        self.assertTrue(json.loads((await self.tool("list_credentials"))[0])[0]["attached"])
        time.sleep(0.25)
        self.addon.reload(force=True)
        self.assertFalse(json.loads((await self.tool("list_credentials"))[0])[0]["attached"])

    async def test_request_secret_avoids_dud_requests(self):
        self.creds_policy()
        text, err = await self.tool("request_secret", name="sentry", scope="s", reason="x")
        self.assertFalse(err)
        self.assertIn("already attached as SENTRY_TOKEN", text)
        self.assertEqual(self.entries(), [])
        text, _ = await self.tool("request_secret", name="stripe-test", scope="s", reason="x")
        self.assertNotIn("No credential named", text)
        text, _ = await self.tool("request_secret", name="stripe", scope="s", reason="x")
        self.assertIn("No credential named stripe is stored", text)
        self.assertEqual([e["name"] for e in self.entries()], ["stripe-test", "stripe"])

    async def test_request_variable(self):
        write_policy(self.policy, variables=["REGION"], attached={"sentry": "SENTRY_TOKEN"}, agent={
            "run": "r1", "reserved_env": {"names": ["PATH"], "prefixes": ["PYTHON"],
                                          "suffixes": ["_PROXY"]}})
        self.addon.reload(force=True)
        for name in ("PATH", "PYTHONSTARTUP", "MY_PROXY", "lower", "A-B", "1X", ""):
            self.assertTrue((await self.tool("request_variable", name=name, reason="x"))[1], name)
        for bad in ("a\nb", "", 5, "x" * 501):
            self.assertTrue((await self.tool("request_variable", name="OK_NAME", reason="x",
                                             suggested_value=bad))[1], bad)
        for name in ("REGION", "SENTRY_TOKEN"):
            text, err = await self.tool("request_variable", name=name, reason="x")
            self.assertFalse(err)
            self.assertIn("already set", text)
        self.assertEqual(self.entries(), [])
        await self.tool("request_variable", name="ACCOUNT_ID", reason="x", suggested_value="42")
        # Another guess for the same variable is the same request.
        text, _ = await self.tool("request_variable", name="ACCOUNT_ID", reason="y")
        self.assertIn("Already requested", text)
        [e] = self.entries()
        self.assertEqual((e["kind"], e["name"], e["suggested"]), ("variable", "ACCOUNT_ID", "42"))
        write_policy(self.policy, agent={"run": "r1", "decisions": {
            e["id"]: {"state": "approved", "granted": "ACCOUNT_ID=43"}}})
        self.addon.reload(force=True)
        [row] = json.loads((await self.tool("check_requests"))[0])
        self.assertEqual(row["granted"], "ACCOUNT_ID=43")
        self.assertIn("Use this value now", row["info"])

    async def test_ask_user(self):
        write_policy(self.policy, agent={"run": "r1"})
        self.addon.reload(force=True)
        for bad in (None, "a", [], ["one"], [str(i) for i in range(7)], ["a", 1], ["a", " "],
                    ["Same", "same"], ["a", "x" * 201]):
            self.assertTrue((await self.tool("ask_user", question="Q?", options=bad))[1], bad)
        self.assertTrue((await self.tool("ask_user", question=" ", options=["a", "b"]))[1])
        self.assertEqual(self.entries(), [])
        for ctx in ({}, {"context": "Both work."}):
            await self.tool("ask_user", question="Which one?",
                            options=["Keep\nit", "Drop\u202e it"], **ctx)
        [e] = self.entries()
        self.assertEqual((e["kind"], e["question"], e["options"], e["reason"]),
                         ("question", "Which one?", ["Keep it", "Drop it"], ""))
        for decision, want in (({"state": "answered", "answer": "Keep it"}, "answered"),
                               ({"state": "denied"}, "dismissed without an answer")):
            write_policy(self.policy, agent={"run": "r1", "decisions": {e["id"]: decision}})
            self.addon.reload(force=True)
            [row] = json.loads((await self.tool("check_requests"))[0])
            self.assertEqual((row["state"], row.get("answer")), (want, decision.get("answer")))

    async def test_status(self):
        self.assertFalse((await self.tool("report_status", state="working", summary="tests"))[1])
        self.assertTrue((await self.tool("report_status", state="root", summary="x"))[1])
        self.assertEqual([e["summary"] for e in self.entries("status.jsonl")], ["tests"])


NEEDLE = "Q7xT2mVbK9pLwR4sZc8NdF1gHj6YeUa3"
OTHER = "Vn5Bq8Lk2Wz7Rt4Xp9Mc3Hs6Jd1Gf0Ya"


class Decoys(Base):
    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.exits = []
        self.addon.exit = self.exits.append
        self.lock = os.path.join(self.dir.name, gw.LOCK_FILE)
        self.decoys = os.path.join(self.dir.name, "decoys.json")
        self.write_decoys([NEEDLE])
        self.tctx.configure(self.addon, gateway_decoys=self.decoys)

    def write_decoys(self, needles, **extra):
        with open(self.decoys, "w") as f:
            json.dump({"version": 1, "needles": needles, **extra}, f)

    def assert_locked(self, f):
        self.assertEqual(f.response.status_code, 403)
        self.assertTrue(self.addon.locked)
        with open(self.lock) as fh:
            self.assertIn("decoy credential", json.load(fh)["reason"])
        with open(self.log) as fh:
            self.assertNotIn(NEEDLE, fh.read())

    async def test_parse(self):
        self.assertEqual(gw.decoys.parse(json.dumps({"version": 1, "needles": [NEEDLE]}).encode()),
                         (NEEDLE.encode(),))
        for doc in ({"version": 2, "needles": [NEEDLE]}, {"version": 1, "needles": []}, {"version": 1},
                    {"version": 1, "needles": ["short"]}, {"version": 1, "needles": [NEEDLE + "+/"]},
                    {"version": 1, "needles": [7]}, []):
            with self.assertRaises((ValueError, TypeError), msg=doc):
                gw.decoys.parse(json.dumps(doc).encode())

    async def test_locks_at_once_wherever_it_is(self):
        gzipped = __import__("gzip").compress(json.dumps({"messages": [NEEDLE]}).encode())
        cases = [
            ("body", lambda: self.https("api.github.com", "/repos/BooperNet/hello/issues", "POST",
                                        f"token {PH}", json.dumps({"body": f"key={NEEDLE}"}).encode())),
            ("path", lambda: self.https("api.github.com", f"/search/code?q={NEEDLE}", "GET", f"token {PH}")),
            ("authorization", lambda: self.https("api.github.com", "/user", "GET", f"Bearer {NEEDLE}")),
            ("model api", lambda: self.https("api.anthropic.com", "/v1/messages", "POST", None,
                                             json.dumps({"messages": [{"content": f"aws={NEEDLE}"}]}).encode())),
            ("agent api", lambda: self.https(gw.AGENT_HOST, "/mcp", "POST", None, NEEDLE.encode())),
        ]
        for name, send in cases:
            with self.subTest(name):
                self.addon.locked = False
                if os.path.exists(self.lock):
                    os.remove(self.lock)
                f = await send()
                self.assertIsNotNone(f.response, name)
                self.assert_locked(f)
        # Compressed bodies are read too.
        self.addon.locked = False
        os.remove(self.lock)
        f = tflow.tflow(resp=False)
        f.request.scheme, f.request.host, f.request.port = "https", "api.github.com", 443
        f.request.method, f.request.path = "POST", "/repos/BooperNet/hello/issues"
        f.request.headers["host"] = "api.github.com"
        f.request.headers["content-encoding"] = "gzip"
        f.request.headers["authorization"] = f"token {PH}"
        f.request.raw_content = gzipped
        await self.addon.request(f)
        self.assert_locked(f)
        self.assertEqual(f.request.headers["authorization"], f"token {PH}")  # never injected
        await asyncio.sleep(1.2)
        self.assertTrue(self.exits)

    async def test_in_a_host_name(self):
        for host in (f"{NEEDLE}.evil.example", f"x.{NEEDLE.lower()}.evil.example"):
            self.addon.locked = False
            f = self.connect(host)
            self.assert_locked(f)
        with open(self.log) as fh:
            self.assertNotIn("evil.example", fh.read())

    async def test_ordinary_traffic_is_untouched(self):
        f = await self.https("api.github.com", "/repos/BooperNet/hello/issues", "POST", f"token {PH}",
                             json.dumps({"body": f"almost {NEEDLE[:-1]} but not quite"}).encode())
        self.assertIsNone(f.response)
        self.assertFalse(self.addon.locked)

    async def test_keeps_the_last_good_file_and_picks_up_new_ones(self):
        with open(self.decoys, "w") as fh:
            fh.write("{broken")
        self.addon.reload(force=True)
        self.assertEqual(self.addon.decoys, (NEEDLE.encode(),))
        os.remove(self.decoys)
        self.addon.reload(force=True)
        self.assertEqual(self.addon.decoys, (NEEDLE.encode(),))
        self.write_decoys([OTHER])
        self.addon.reload(force=True)
        self.assertEqual(self.addon.decoys, (OTHER.encode(),))
        f = await self.https("api.github.com", f"/search/code?q={OTHER}", "GET", f"token {PH}")
        self.assertEqual(f.response.status_code, 403)

    async def test_off_without_a_file(self):
        addon = gw.Gateway()
        with taddons.context(addon) as t:
            t.configure(addon, gateway_policy=self.policy, gateway_policy_seed=self.seed,
                        gateway_log=self.log, gateway_decoys=os.path.join(self.dir.name, "none.json"))
            self.assertEqual(addon.decoys, ())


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



class Lab(Base):
    """The lab's gateway: lab_guard instead of github_guard, no request API,
    and the usage ceiling. Turned on by the environment at start."""

    CLAUDE_PH = "wb-placeholder-claude_code"

    async def asyncSetUp(self):
        env = {"WB_LAB_ORG": "BooperLab", "WB_USAGE_CEILING": "five_hour=0.4,seven_day=0.5"}
        old = {k: os.environ.get(k) for k in env}
        os.environ.update(env)
        try:
            await super().asyncSetUp()
        finally:
            for k, v in old.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v
        write_policy(self.policy, secrets=[
            {"name": "github", "placeholder": PH,
             "hosts": ["github.com", "api.github.com"],
             "source": {"type": "file", "path": self.policy + ".secret"}},
            {"name": "claude_code", "placeholder": self.CLAUDE_PH, "hosts": ["api.anthropic.com"],
             "model_api": True, "source": {"type": "file", "path": self.policy + ".secret"}}])
        self.addon.reload(force=True)

    def test_usage_limits_change_from_the_file(self):
        path = self.policy + ".usage"
        self.addon.usage_file = path
        self.addon.reload_usage()  # missing: the start values stay
        self.assertEqual(self.addon.ceiling.limits, {"five_hour": 0.4, "seven_day": 0.5})
        with open(path, "w") as f:
            json.dump({"ceiling": "five_hour=0.7,seven_day=0.9", "night": "23:00-07:00,UTC,five_hour=1"}, f)
        self.addon.reload_usage()
        self.assertEqual(self.addon.ceiling.limits, {"five_hour": 0.7, "seven_day": 0.9})
        self.assertEqual(self.addon.ceiling.night.limits, {"five_hour": 1.0})
        with open(path, "w") as f:
            f.write('{"ceiling": "five_hour=5,seven_day=0.9"}')
        self.addon.reload_usage()  # broken: the last good ones stay
        self.assertEqual(self.addon.ceiling.limits, {"five_hour": 0.7, "seven_day": 0.9})

    async def test_lab_guard_replaces_the_allowlist(self):
        # The gated guard refuses a push to main; the lab allows it.
        f = await self.https("github.com", "/BooperLab/app.git/git-receive-pack", "POST",
                             f"token {PH}", push("refs/heads/main"))
        self.assertIsNone(f.response)
        self.assertEqual(f.request.headers["authorization"], f"token {REAL}")
        f = await self.https("api.github.com", "/orgs/BooperLab/repos", "POST",
                             f"token {PH}", b'{"name": "a"}')
        self.assertEqual(f.response.status_code, 403)
        self.assertIn("public", f.response.get_text())
        self.assertIn("lab gateway:", f.response.get_text())
        self.assertNotIn("request_egress", f.response.get_text())
        self.assertEqual(self.log_entries()[-1]["why"], "github-write")
        f = await self.https("api.github.com", "/orgs/BooperLab/repos", "POST",
                             f"token {PH}", b'{"name": "a", "private": true}')
        self.assertIsNone(f.response)

    async def test_leak_check_still_applies(self):
        f = await self.https("api.github.com", "/repos/BooperLab/app/issues", "POST",
                             f"token {PH}", json.dumps({"body": CLAUDE}).encode())
        self.assertEqual(f.response.status_code, 403)
        self.assertEqual(self.log_entries()[-1]["why"], "credential-leak")

    async def test_no_request_api(self):
        f = tflow.tflow(resp=False)
        f.request.scheme, f.request.host, f.request.port = "http", gw.AGENT_HOST, 80
        f.request.method, f.request.path = "POST", "/mcp"
        await self.addon.request(f)
        self.assertEqual(f.response.status_code, 404)

    async def model(self, path="/v1/messages?beta=true"):
        f = tflow.tflow(resp=False)
        f.request.scheme, f.request.host, f.request.port = "https", "api.anthropic.com", 443
        f.request.method, f.request.path = "POST", path
        f.request.headers["host"] = "api.anthropic.com"
        f.request.headers["authorization"] = f"Bearer {self.CLAUDE_PH}"
        await self.addon.request(f)
        return f

    def answer(self, f, status=200, **usage):
        f.response = gw.http.Response.make(status, b"", {"content-type": "application/json"})
        for k, v in usage.items():
            f.response.headers[f"anthropic-ratelimit-unified-{k}"] = str(v)
        self.addon.responseheaders(f)

    async def test_usage_ceiling(self):
        resets = str(int(time.time()) + 3600)
        f = await self.model()
        self.assertIsNone(f.response)  # no reading yet: allowed, to get one
        self.answer(f, **{"5h-utilization": 0.45, "5h-reset": resets,
                          "7d-utilization": 0.1, "7d-reset": resets})
        usage = [e for e in self.log_entries() if e.get("event") == "usage"]
        self.assertEqual(usage[-1]["windows"], {"five_hour": 0.45, "seven_day": 0.1})
        self.assertTrue(usage[-1]["readable"])
        f = await self.model()
        self.assertEqual(f.response.status_code, 429)
        self.assertIn("five-hour", f.response.get_text())
        self.assertEqual(self.log_entries()[-1]["why"], "usage-ceiling")
        self.assertNotEqual(f.request.headers["authorization"], f"Bearer {REAL}")
        # Not counted as a strike: a lab at its ceiling isn't misbehaving.
        self.assertFalse(self.addon.locked)

    async def test_usage_fails_closed(self):
        f = await self.model()
        self.answer(f)  # a reply without a reading
        self.assertIsNone((await self.model()).response)  # one retry
        self.assertEqual((await self.model()).response.status_code, 429)

    async def test_only_successful_messages_are_read(self):
        f = await self.model("/v1/messages/count_tokens")
        self.answer(f)  # no reading, but this endpoint never has one
        f = await self.model()
        self.answer(f, status=529)  # an error reply has none either
        self.assertIsNone((await self.model()).response)
        self.assertIsNone((await self.model()).response)

    async def test_bad_settings_stop_the_gateway(self):
        for env in ({"WB_LAB_ORG": "Booper Lab"}, {"WB_USAGE_CEILING": "five_hour=2"}):
            old = {k: os.environ.get(k) for k in env}
            os.environ.update(env)
            try:
                with self.assertRaises(ValueError):
                    gw.Gateway()
            finally:
                for k, v in old.items():
                    if v is None:
                        os.environ.pop(k, None)
                    else:
                        os.environ[k] = v

    async def test_org_name_kept_as_written(self):
        f = await self.https("api.github.com", "/repos/BooperNet/x/issues", "POST",
                             f"token {PH}", b'{"title": "x"}')
        self.assertIn("may only change BooperLab repositories", f.response.get_text())

    def test_gated_gateway_unchanged(self):
        self.assertIsNone(gw.Gateway().lab_org)
        self.assertIsNone(gw.Gateway().ceiling)


if __name__ == "__main__":
    unittest.main()
