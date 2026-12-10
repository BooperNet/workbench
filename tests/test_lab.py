"""Tests for bin/lab and the lab VM's config. They don't need Lima or a VM:
`bin/lab check` runs the real wall checks against a running VM."""

import importlib.machinery
import importlib.util
import re
import shutil
import subprocess
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent

loader = importlib.machinery.SourceFileLoader("lab", str(ROOT / "bin" / "lab"))
spec = importlib.util.spec_from_loader("lab", loader)
lab = importlib.util.module_from_spec(spec)
loader.exec_module(lab)


def done(stdout: str = "", returncode: int = 0) -> subprocess.CompletedProcess:
    return subprocess.CompletedProcess([], returncode, stdout, "")


class LimaConfig(unittest.TestCase):
    text = (ROOT / "lab" / "lima.yaml").read_text()

    def rules(self) -> list[str]:
        body = self.text.split("portForwards:", 1)[1]
        return [r for r in re.split(r"\n- ", "\n" + body) if r.strip()]

    def test_no_mounts(self) -> None:
        self.assertRegex(self.text, r"(?m)^mounts: \[\]$")

    def test_only_the_ingress_is_forwarded_to_loopback(self) -> None:
        rules = self.rules()
        forwards = [r for r in rules if "ignore: true" not in r]
        self.assertEqual(len(forwards), 1)
        self.assertIn(f"guestPort: {lab.INGRESS_PORT}", forwards[0])
        self.assertIn('hostIP: "127.0.0.1"', forwards[0])
        # It comes first (the first matching rule wins), and everything else on
        # both loopback and all addresses is ignored after it.
        self.assertIs(rules[0], forwards[0])
        ignored = [r for r in rules[1:] if "ignore: true" in r]
        self.assertEqual(len(ignored), 2)
        for r in ignored:
            self.assertIn("guestPortRange: [1, 65535]", r)
            self.assertIn("proto: any", r)
        self.assertTrue(any('guestIP: "0.0.0.0"' in r for r in ignored))
        self.assertTrue(any('guestIP: "127.0.0.1"' in r for r in ignored))


class Provision(unittest.TestCase):
    text = (ROOT / "lab" / "provision.sh").read_text()

    def test_wall_rejects_everything_but_the_gateway(self) -> None:
        wall = self.text.split("table inet labwall {", 1)[1].split("\n}", 1)[0]
        lines = [l.strip() for l in wall.splitlines() if l.strip() not in ("", "}")]
        self.assertEqual(lines[-2:], [
            'oifname "lo" ip daddr 127.0.0.1 tcp dport $GATEWAY_PORT accept',
            "counter reject with icmpx admin-prohibited",
        ])
        self.assertIn("table inet", self.text)  # IPv4 and IPv6 alike

    def test_resolver_masked_with_its_sockets(self) -> None:
        self.assertIn("systemctl mask $resolved_units", self.text)
        self.assertIn("systemd-resolved-varlink.socket", self.text)
        self.assertIn("rm -rf /run/systemd/resolve", self.text)

    def test_service_never_restarted(self) -> None:
        # A restart flushes every table, including netavark's.
        self.assertNotIn("restart nftables", self.text)
        starts = [l for l in self.text.splitlines() if "start nftables" in l]
        self.assertEqual(starts, [
            "systemctl is-active -q nftables.service || systemctl start nftables.service"])

    @unittest.skipUnless(shutil.which("bash"), "needs bash")
    def test_syntax(self) -> None:
        subprocess.run(["bash", "-n", str(ROOT / "lab" / "provision.sh")], check=True)


class Commands(unittest.TestCase):
    def setUp(self) -> None:
        self.calls: list[tuple[list[str], dict]] = []

        def fake_run(args, **kw):
            self.calls.append((args, kw))
            if args[1:3] == ["list", "--json"]:
                return done(self.listing)
            return done()

        self.listing = ""
        p = mock.patch.object(lab, "run", side_effect=fake_run)
        p.start()
        self.addCleanup(p.stop)

    def running(self) -> None:
        self.listing = '{"name": "lab", "status": "Running"}\n'

    def test_create_never_mounts(self) -> None:
        with mock.patch.object(lab, "cmd_provision"), \
             mock.patch.object(lab, "cmd_check", return_value=True):
            lab.cmd_create(SimpleNamespace())
        create = next(a for a, _ in self.calls if a[1] == "create")
        self.assertIn("--mount-none", create)

    def test_create_fails_when_a_wall_check_fails(self) -> None:
        with mock.patch.object(lab, "cmd_provision"), \
             mock.patch.object(lab, "cmd_check", return_value=False):
            with self.assertRaises(lab.LabError):
                lab.cmd_create(SimpleNamespace())

    def test_create_refuses_an_existing_vm(self) -> None:
        self.running()
        with self.assertRaises(lab.LabError):
            lab.cmd_create(SimpleNamespace())

    def test_provision_sends_the_script_on_stdin(self) -> None:
        self.running()
        lab.cmd_provision(SimpleNamespace())
        args, kw = self.calls[-1]
        self.assertEqual(args[-3:], ["sudo", "bash", "-s"])
        self.assertEqual(kw["input"], (ROOT / "lab" / "provision.sh").read_text())

    def test_destroy_needs_the_name(self) -> None:
        self.running()
        with mock.patch("builtins.input", return_value="yes"):
            with self.assertRaises(lab.LabError):
                lab.cmd_destroy(SimpleNamespace(yes=False))
        self.assertFalse(any(a[1] == "delete" for a, _ in self.calls))
        with mock.patch("builtins.input", return_value="lab"):
            lab.cmd_destroy(SimpleNamespace(yes=False))
        self.assertTrue(any(a[1:3] == ["delete", "-f"] for a, _ in self.calls))

    def test_lab_commands_run_as_lab(self) -> None:
        lab.shell("true", user="lab")
        args, _ = self.calls[-1]
        self.assertEqual(args[args.index("--") + 1:][:4], ["sudo", "-u", "lab", "-i"])


class Checks(unittest.TestCase):
    def test_blocked_fails_when_the_command_succeeds(self) -> None:
        c = lab.Checks()
        with mock.patch.object(lab, "shell", return_value=done(returncode=0)), \
             mock.patch("builtins.print"):
            c.blocked("lab can't reach the internet", "curl ...")
        self.assertEqual(c.failed, ["lab can't reach the internet"])

    def test_blocked_passes_when_the_command_fails(self) -> None:
        c = lab.Checks()
        with mock.patch.object(lab, "shell", return_value=done(returncode=7)), \
             mock.patch("builtins.print"):
            c.blocked("lab can't reach the internet", "curl ...")
        self.assertEqual(c.failed, [])

    def test_home_check_script(self) -> None:
        # The script must succeed (a wall failure) only if another home lists.
        call = next(l for l in (ROOT / "bin" / "lab").read_text().splitlines()
                    if "ls \\\"$h\\\"" in l)
        self.assertIn("&& exit 0", call)


if __name__ == "__main__":
    unittest.main()
