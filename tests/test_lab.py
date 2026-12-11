"""Tests for bin/lab and the lab VM's config. They don't need Lima or a VM:
`bin/lab check` runs the real wall checks against a running VM."""

import importlib.machinery
import importlib.util
import json
import re
import shutil
import subprocess
import tempfile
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
            "ct original ip daddr 127.0.0.1 ct original proto-dst $GATEWAY_PORT "
            "meta l4proto tcp accept",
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


labd_loader = importlib.machinery.SourceFileLoader("labd", str(ROOT / "lab" / "labd.py"))
labd_spec = importlib.util.spec_from_loader("labd", labd_loader)
labd = importlib.util.module_from_spec(labd_spec)
labd_loader.exec_module(labd)

CFG = {"org": "BooperLab", "app_id": "1", "installation_id": "2",
       "permissions": {"contents": "write"}, "git_name": "bot[bot]", "git_email": "b@x",
       "trusted": ["someone", "bot[bot]"], "ceiling": "five_hour=0.5,seven_day=0.75",
       "interval_minutes": 15, "max_runs": 2, "run_timeout_minutes": 60, "run_memory": "2g"}


class Labd(unittest.TestCase):
    def test_policy_has_no_secret_values(self):
        pol = labd.policy(CFG)
        sources = [s["source"] for s in pol["secrets"]]
        self.assertEqual(sources[0]["key_path"], "/run/secrets/github_app_key")
        self.assertEqual(sources[1]["path"], "/run/secrets/claude_token")
        self.assertTrue(pol["secrets"][1]["model_api"])
        self.assertEqual(pol["mode"], "enforce")

    def test_run_args(self):
        with mock.patch.object(labd, "lab_uid", return_value=1000):
            args = labd.run_args(CFG, "lab-run-x")
        joined = " ".join(args)
        for flag in ("--read-only", "--cap-drop ALL", "no-new-privileges", "--timeout 3600",
                     "keep-id:uid=10001,gid=10001", "HTTPS_PROXY=http://127.0.0.1:3128",
                     "CLAUDE_CODE_OAUTH_TOKEN=wb-placeholder-claude_code",
                     "GH_TOKEN=wb-placeholder-github", "/run/user/1000/podman/podman.sock"):
            self.assertIn(flag, joined)
        self.assertEqual(args[-1], labd.RUN_IMAGE)
        # Placeholders only: no secret is mounted into a run.
        self.assertNotIn("--secret", args)

    def test_prompt(self):
        with tempfile.TemporaryDirectory() as d:
            etc, src = Path(d) / "etc", Path(d) / "src"
            (src / "lab").mkdir(parents=True)
            etc.mkdir()
            (src / "lab" / "run-prompt.md").write_text(
                (ROOT / "lab" / "run-prompt.md").read_text())
            (etc / "charter.md").write_text("Build a thing.\n")
            (etc / "note.md").write_text("Focus on tests.\n")
            with mock.patch.object(labd, "ETC", etc), mock.patch.object(labd, "SRC", src):
                text = labd.prompt(CFG)
        self.assertIn("**BooperLab**", text)
        self.assertIn("someone, bot[bot]", text)
        self.assertIn("Build a thing.", text)
        self.assertIn("Focus on tests.", text)
        self.assertNotRegex(text, r"\{(org|trusted|timeout|max_runs|ingress)\}")

    def test_tick_backs_off_by_ceiling_minutes_not_interval(self):
        cfg = {**CFG, "interval_minutes": 2, "ceiling_backoff_minutes": 15}
        with tempfile.TemporaryDirectory() as d, \
                mock.patch.object(labd, "STOPPED", Path(d) / "stopped"), \
                mock.patch.object(labd, "config", return_value=cfg), \
                mock.patch.object(labd, "start_gateway"), mock.patch.object(labd, "harvest"), \
                mock.patch.object(labd, "locked", return_value=False), \
                mock.patch.object(labd, "running_runs", return_value=[]), \
                mock.patch.object(labd, "start_run") as start, \
                mock.patch.object(labd, "recently_at_ceiling", return_value=True) as ceil:
            labd.cmd_tick(None)
        ceil.assert_called_once_with(15.0)
        start.assert_not_called()

    def test_ceiling_backoff_defaults_to_15(self):
        self.assertEqual(labd.ceiling_backoff({}), 15.0)

    def test_probes_require_the_gateways_own_refusal(self):
        for what, _, refusal in labd.PROBES:
            if refusal is not None:
                self.assertTrue(refusal.strip(), what)


class Sync(unittest.TestCase):
    def test_run_summary(self):
        text = "\n".join([
            json.dumps({"type": "system", "subtype": "init"}),
            json.dumps({"type": "assistant", "message": {"content": []}}),
            json.dumps({"type": "result", "subtype": "success", "result": "Merged #6", "duration_ms": 900,
                        "num_turns": 4}),
        ])
        self.assertEqual(lab.run_summary(text),
                         {"result": "Merged #6", "ok": True, "duration_ms": 900, "turns": 4})
        self.assertEqual(lab.run_summary("not json\n{broken"), {})

    def test_only_start_and_stop_are_carried_out(self):
        with tempfile.TemporaryDirectory() as d:
            lab_dir = Path(d)
            (lab_dir / "requests").mkdir()
            good, bad, odd = "0123456789abcdef", "fedcba9876543210", "../../x"
            (lab_dir / "requests" / f"{good}.json").write_text('{"action": "stop"}')
            (lab_dir / "requests" / f"{bad}.json").write_text('{"action": "destroy"}')
            (lab_dir / "requests" / f"{odd}.json".replace("/", "_")).write_text('{"action": "stop"}')
            with mock.patch.object(lab, "labd", return_value=done("stopped")) as call:
                lab.handle_requests(lab_dir)
            self.assertEqual([c.args[0] for c in call.call_args_list], ["stop"])
            results = {p.stem: json.loads(p.read_text()) for p in (lab_dir / "results").glob("*.json")}
            self.assertTrue(results[good]["ok"])
            self.assertFalse(results[bad]["ok"])
            self.assertEqual(list((lab_dir / "requests").glob("*.json")), [])
