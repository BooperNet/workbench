"""Tests for the leak check. The credentials are fake, and are put together
here so that secret scanners don't flag this file."""

import json
import unittest

import leak_check

FAKE = {
    "Claude or Anthropic credential": "sk-" + "ant-oat01-" + "Ab1_" * 12,
    "GitHub token": "gh" + "s_" + "Ab1" * 12,
    "private key": "-----BEGIN RSA " + "PRIVATE KEY-----\n" + "MIIEabcd" * 5,
    "Slack token": "xox" + "b-" + "1234567890-" * 3,
    "npm token": "npm" + "_" + "aB1" * 12,
}
CLAUDE = FAKE["Claude or Anthropic credential"]


class LeakCheck(unittest.TestCase):
    def check(self, target="/graphql", headers=None, body=b""):
        return leak_check.check(target, headers or {}, body)

    def test_every_kind_in_json(self):
        for kind, value in FAKE.items():
            for doc in ({"body": f"see {value} here"}, {"variables": {"input": [{"x": value}]}},
                        {value: 1}):
                self.assertEqual(self.check(body=json.dumps(doc).encode()), kind)
        self.assertEqual(self.check(body=json.dumps({"x": FAKE["private key"].replace("\n", "\r\n")}).encode()),
                         "private key")
        self.assertIsNotNone(self.check(body=b'{"q":"' + b"github_pat_" + b"a1" * 20 + b'"}'))

    def test_json_escapes_dont_hide_it(self):
        escaped = "".join(f"\\u{ord(c):04x}" for c in CLAUDE)
        self.assertIsNotNone(self.check(body=f'{{"body":"{escaped}"}}'.encode()))
        self.assertIsNotNone(self.check(body=f' \n["{escaped}"]'.encode()))

    def test_url_and_headers(self):
        self.assertIsNotNone(self.check(f"/search/issues?q={CLAUDE}"))
        self.assertIsNotNone(self.check("/x?q=" + "".join(f"%{ord(c):02x}" for c in CLAUDE)))
        self.assertIsNotNone(self.check(headers={"X-Note": CLAUDE}))
        self.assertIsNone(self.check(headers={"Authorization": f"Bearer {CLAUDE}"}))

    def test_branch_name_in_push(self):
        self.assertIsNotNone(self.check("/a/b/git-receive-pack", body=f"refs/heads/wb/{CLAUDE}\0".encode()))

    def test_ordinary_text(self):
        for text in ("sk-ant-", "use sk-ant-oat01-... or sk-ant-api03-xxxx", "ghp_xxxx", "github_pat_...",
                     "-----BEGIN RSA PRIVATE KEY-----", "-----BEGIN PUBLIC KEY-----\n" + "MIIB" * 20,
                     "wb-placeholder-github", "wb-placeholder-claude_code", "a" * 40, "0123456789abcdef" * 4,
                     "npm_config_cache", "100% done", "xoxb-"):
            self.assertIsNone(self.check(body=json.dumps({"body": text}).encode()), text)

    def test_unreadable_bodies_dont_crash(self):
        for body in (None, b"", b"\xff\xfe", b"{", b"[" * 100_000, b'{"a":' * 5000 + b"1" + b"}" * 5000):
            self.assertIsNone(self.check(body=body))


if __name__ == "__main__":
    unittest.main()
