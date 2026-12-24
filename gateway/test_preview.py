"""Tests for preview.py (run in the gateway image: `make test-gateway`)."""

import base64
import json
import tempfile
import time
import unittest
from pathlib import Path

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import padding, rsa

import preview

ISS = "https://team.example.com"
AUD = "aud-123"
EMAILS = {"me@example.com"}


def b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def jwk(key, kid):
    n = key.public_key().public_numbers()
    return {"kty": "RSA", "kid": kid, "alg": "RS256",
            "n": b64(n.n.to_bytes((n.n.bit_length() + 7) // 8, "big")),
            "e": b64(n.e.to_bytes(3, "big"))}


def sign(key, claims, kid="k1", alg="RS256"):
    head = b64(json.dumps({"alg": alg, "kid": kid}).encode())
    body = b64(json.dumps(claims).encode())
    sig = key.sign(f"{head}.{body}".encode(), padding.PKCS1v15(), hashes.SHA256())
    return f"{head}.{body}.{b64(sig)}"


KEY = rsa.generate_private_key(public_exponent=65537, key_size=2048)
OTHER = rsa.generate_private_key(public_exponent=65537, key_size=2048)


class Routing(unittest.TestCase):
    def test_preview_hosts(self):
        self.assertEqual(preview.route("pv-web.boopernet.dev", "boopernet.dev"), "wb-web-preview")
        self.assertEqual(preview.route("PV-Web.boopernet.dev:443", "boopernet.dev"), "wb-web-preview")

    def test_everything_else(self):
        for host in (None, "", "workbench.boopernet.dev", "pv-.boopernet.dev",
                     "pv-_selftest.boopernet.dev", "pv-a.b.boopernet.dev", "pv-web.boopernet.dev.evil.com",
                     "pv-web.boopernetxdev", "pv-1abc.boopernet.dev",
                     "pv-abcdefghijklmnopqrstu.boopernet.dev", "pv-web%2e.boopernet.dev"):
            self.assertIsNone(preview.route(host, "boopernet.dev"), host)


class LabRouting(unittest.TestCase):
    def test_lab_hosts_go_to_the_lab_sidecar(self):
        for host in ("lab-shop.boopernet.dev", "LAB-Shop.boopernet.dev:443", "lab-a1-b.boopernet.dev"):
            self.assertEqual(preview.route(host, "boopernet.dev"), preview.LAB_SIDECAR, host)
            self.assertTrue(preview.is_lab_host(host.split(":")[0], "boopernet.dev"), host)

    def test_not_lab_hosts(self):
        for host in ("lab.boopernet.dev", "lab-.boopernet.dev", "lab-a.b.boopernet.dev",
                     "lab-web.boopernet.dev.evil.com", "lab-1abc.boopernet.dev",
                     "lab-abcdefghijklmnopqrstu.boopernet.dev", "xlab-web.boopernet.dev",
                     "lab-web%2e.boopernet.dev", "lab-_x.boopernet.dev"):
            self.assertNotEqual(preview.route(host, "boopernet.dev"), preview.LAB_SIDECAR, host)
            self.assertFalse(preview.is_lab_host(host, "boopernet.dev"), host)

    def test_workbench_names_cant_take_the_lab_sidecar(self):
        # pv-lab would be wb-lab-preview too, so `wb` must refuse a workbench named lab.
        self.assertEqual(preview.route("pv-lab.boopernet.dev", "boopernet.dev"), preview.LAB_SIDECAR)


class Tokens(unittest.TestCase):
    def setUp(self):
        self.fetches = 0

        def fetch():
            self.fetches += 1
            return {"keys": [jwk(KEY, "k1")]}
        self.keys = preview.Keys("https://x", fetch)
        self.keys.refresh(time.time())

    def claims(self, **over):
        now = int(time.time())
        return {"iss": ISS, "aud": [AUD], "email": "Me@Example.com", "exp": now + 600,
                "nbf": now - 5, **over}

    def check(self, token):
        return preview.verify(token, self.keys, ISS, AUD, EMAILS, time.time())

    def test_valid(self):
        self.assertEqual(self.check(sign(KEY, self.claims())), "me@example.com")
        self.assertEqual(self.check(sign(KEY, self.claims(aud=AUD))), "me@example.com")

    def test_refused(self):
        now = int(time.time())
        bad = [
            "", "x", "a.b", "a.b.c.d", "a.b.c",
            sign(OTHER, self.claims()),                    # someone else's key
            sign(KEY, self.claims(), kid="nope"),          # unknown key
            sign(KEY, self.claims(), alg="HS256"),         # not RS256
            sign(KEY, self.claims(iss="https://evil")),
            sign(KEY, self.claims(aud=["other"])),         # another Access app
            sign(KEY, self.claims(exp=now - 3600)),
            sign(KEY, self.claims(exp="soon")),
            sign(KEY, self.claims(nbf=now + 3600)),
            sign(KEY, self.claims(email="else@example.com")),
            sign(KEY, self.claims(email="")),
            sign(KEY, {k: v for k, v in self.claims().items() if k != "exp"}),
        ]
        for token in bad:
            with self.assertRaises(preview.AuthError, msg=token[:40]):
                self.check(token)

    def test_tampered_body(self):
        head, _, sig = sign(KEY, self.claims()).split(".")
        body = b64(json.dumps(self.claims(email="me@example.com", aud=[AUD, "x"])).encode())
        with self.assertRaises(preview.AuthError):
            self.check(f"{head}.{body}.{sig}")

    def test_refresh_is_rate_limited(self):
        now = time.time()
        self.keys.refresh(now)
        self.keys.refresh(now + 1)
        self.assertEqual(self.fetches, 1)
        self.keys.refresh(now + preview.KEYS_RETRY + 1)
        self.assertEqual(self.fetches, 2)

    def test_failed_fetch_keeps_keys(self):
        def broken():
            raise OSError("down")
        self.keys._fetch = broken
        with self.assertLogs("preview", "WARNING"):
            self.keys.refresh(time.time() + 3 * preview.KEYS_RETRY)
        self.assertIsNotNone(self.keys.get("k1"))


class SharedHost(unittest.IsolatedAsyncioTestCase):
    """The lab sidecar with one host that has its own Access application."""

    async def status(self, host, authority="", version="HTTP/1.1", **claims):
        from mitmproxy.test import taddons, tflow
        addon = preview.Preview()
        addon.keys = preview.Keys("https://x", lambda: {"keys": [jwk(KEY, "k1")]})
        addon.keys.refresh(time.time())
        flow = tflow.tflow()
        flow.request.host_header = host
        flow.request.authority = authority
        flow.request.http_version = version
        self.flow = flow
        now = int(time.time())
        flow.request.headers["cf-access-jwt-assertion"] = sign(
            KEY, {"iss": "https://team.example.com", "exp": now + 600, **claims})
        with tempfile.TemporaryDirectory() as d, taddons.context(addon) as tctx:
            files = {"aud": AUD, "shared": "aud-shared", "emails": " ".join(EMAILS)}
            for name, value in files.items():
                (Path(d) / name).write_text(value)
            tctx.options.update(preview_role="sidecar", preview_lab_domain="boopernet.dev",
                                preview_shared_host="lab-game.boopernet.dev",
                                preview_team="team.example.com",
                                preview_aud_file=f"{d}/aud", preview_shared_aud_file=f"{d}/shared",
                                preview_emails_file=f"{d}/emails")
            await addon.requestheaders(flow)
        return flow.response.status_code if flow.response else 200

    async def test_only_the_checked_host_is_passed_on(self):
        friend = {"email": "friend@example.com", "aud": ["aud-shared"]}
        self.assertEqual(await self.status("lab-game.boopernet.dev",
                                           authority="lab-bike.boopernet.dev", **friend), 200)
        self.assertEqual(self.flow.request.authority, "")
        self.assertEqual(self.flow.request.headers["host"], "lab-game.boopernet.dev")

    async def test_only_http_1(self):
        friend = {"email": "friend@example.com", "aud": ["aud-shared"]}
        for version in ("HTTP/2.0", "HTTP/3", "HTTP/9"):
            self.assertEqual(await self.status("lab-bike.boopernet.dev", version=version,
                                               authority="lab-game.boopernet.dev", **friend), 400)

    async def test_who_gets_in_where(self):
        game, other = "lab-game.boopernet.dev", "lab-bike.boopernet.dev"
        friend = {"email": "friend@example.com", "aud": ["aud-shared"]}
        me = {"email": "me@example.com", "aud": [AUD]}
        self.assertEqual(await self.status(game, **friend), 200)
        self.assertEqual(await self.status(other, **friend), 403)
        self.assertEqual(await self.status(other, **{**friend, "aud": [AUD]}), 403)
        self.assertEqual(await self.status(other, **me), 200)
        self.assertEqual(await self.status(other, **{**me, "aud": ["aud-shared"]}), 403)
        self.assertEqual(await self.status(game, **me), 403)  # the other app's token
        self.assertEqual(await self.status(game, aud=["aud-shared"]), 403)  # no email


class UserId(unittest.TestCase):
    def test_stable_opaque_and_per_user(self):
        a = preview.user_id("a@example.com")
        self.assertRegex(a, r"^[0-9a-f]{32}$")
        self.assertEqual(a, preview.user_id("a@example.com"))
        self.assertNotEqual(a, preview.user_id("b@example.com"))


class Cookies(unittest.TestCase):
    def test_strip_access_cookies(self):
        self.assertEqual(preview.strip_cookies("CF_Authorization=abc; theme=dark; CF_Binding=x"),
                         "theme=dark")
        self.assertEqual(preview.strip_cookies("CF_Authorization=abc"), "")
        self.assertEqual(preview.strip_cookies("a=1;b=2"), "a=1; b=2")

    def test_domain_cookies(self):
        self.assertTrue(preview.has_domain("s=1; Path=/; Domain=.boopernet.dev"))
        self.assertTrue(preview.has_domain("s=1; domain=boopernet.dev; Secure"))
        self.assertFalse(preview.has_domain("s=1; Path=/; Secure; HttpOnly"))
        self.assertFalse(preview.has_domain("domain=1; Path=/"))  # a cookie named "domain"


if __name__ == "__main__":
    unittest.main()
