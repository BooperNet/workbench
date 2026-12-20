"""Tests for bin/lab and the lab VM's config. They don't need Lima or a VM:
`bin/lab check` runs the real wall checks against a running VM."""

import importlib.machinery
import importlib.util
import json
import re
import shutil
import subprocess
import os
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
    def test_usage_file_and_limits_view(self):
        cfg = {**CFG, "weekly_share": 0.75, "timezone": "Europe/Oslo",
               "night": {"hours": "23:00-07:00", "limits": "five_hour=1"}}
        self.assertEqual(labd.limits_view(cfg), {"weekly_share": 0.75, "five_hour": 0.5, "seven_day": 0.75,
                                                 "night_five_hour": 1.0, "night_hours": "23:00-07:00"})
        self.assertIsNone(labd.limits_view(CFG)["night_five_hour"])
        with tempfile.TemporaryDirectory() as d, mock.patch.object(labd, "STATE", Path(d)):
            (Path(d) / "gateway").mkdir()
            self.assertTrue(labd.write_usage_file(cfg))
            self.assertFalse(labd.write_usage_file(cfg))
            doc = json.loads((Path(d) / "gateway" / "usage.json").read_text())
            self.assertEqual(doc, {"ceiling": "five_hour=0.5,seven_day=0.75",
                                   "night": "23:00-07:00,Europe/Oslo,five_hour=1"})
            self.assertTrue(labd.write_usage_file(CFG))
            self.assertIsNone(json.loads((Path(d) / "gateway" / "usage.json").read_text())["night"])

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

    def _runs(self, d: Path, starts: list[str], ends: list[float]) -> None:
        (d / "runs").mkdir()
        for name, end in zip(starts, ends):
            f = d / "runs" / f"lab-run-{name}.jsonl"
            f.write_text("{}")
            os.utime(f, (end, end))

    def test_idle_after_three_runs_without_a_push(self):
        from datetime import datetime, timezone
        t = lambda hms: datetime.strptime("20261213-" + hms, "%Y%m%d-%H%M%S").replace(tzinfo=timezone.utc).timestamp()
        starts = ["20261213-" + x for x in ("100000", "100500", "101000", "101500")]
        ends = [t("100400"), t("100900"), t("101400"), t("101900")]
        push = [{"event": "request", "path": "/BooperLab/bike.git/git-receive-pack", "ts": "2026-12-13T10:02:00Z"}]
        with tempfile.TemporaryDirectory() as d, mock.patch.object(labd, "STATE", Path(d)), \
                mock.patch.object(labd, "ETC", Path(d) / "etc"):
            self._runs(Path(d), starts, ends)
            now = t("102000")
            self.assertEqual(labd.idle_wait(CFG, now, push), t("101900") + 30 * 60)
            self.assertIsNone(labd.idle_wait(CFG, t("105000"), push))  # backoff over
            late = [{**push[0], "ts": "2026-12-13T10:16:00Z"}]
            self.assertIsNone(labd.idle_wait(CFG, now, late))  # the last run pushed
            self.assertIsNone(labd.idle_wait({**CFG, "idle_after_runs": 0}, now, push))
            (Path(d) / "etc").mkdir()
            note = Path(d) / "etc" / "note.md"
            note.write_text("do something")
            os.utime(note, (t("101930"), t("101930")))
            self.assertIsNone(labd.idle_wait(CFG, now, push))  # a new note wakes it

    def test_tick_waits_when_idle(self):
        with tempfile.TemporaryDirectory() as d, \
                mock.patch.object(labd, "STOPPED", Path(d) / "stopped"), \
                mock.patch.object(labd, "config", return_value=CFG), \
                mock.patch.object(labd, "start_gateway"), mock.patch.object(labd, "harvest"), \
                mock.patch.object(labd, "locked", return_value=False), \
                mock.patch.object(labd, "ceiling_until", return_value=None), \
                mock.patch.object(labd, "tail_log", return_value=[]), \
                mock.patch.object(labd, "recently_at_ceiling", return_value=False), \
                mock.patch.object(labd, "summary_due", return_value=False), \
                mock.patch.object(labd, "pace", return_value=None), \
                mock.patch.object(labd, "running_runs", return_value=[]), \
                mock.patch.object(labd, "idle_wait", return_value=9e9), \
                mock.patch.object(labd, "start_run") as start:
            labd.cmd_tick(None)
        start.assert_not_called()

    def test_night_release_steps_up_at_each_night(self):
        from datetime import datetime
        from zoneinfo import ZoneInfo
        oslo = ZoneInfo("Europe/Oslo")
        at = lambda d, h, m=0: datetime(2026, 12, d, h, m, tzinfo=oslo).timestamp()
        cfg = {**CFG, "timezone": "Europe/Oslo", "weekly_share": 0.7, "release": "night",
               "night": {"hours": "23:00-07:00", "limits": "five_hour=1"}}
        self.assertEqual(labd.night_starts(cfg, at(10, 12), at(10, 22, 59)), 0)
        self.assertEqual(labd.night_starts(cfg, at(10, 12), at(10, 23, 1)), 1)
        self.assertEqual(labd.night_starts(cfg, at(16, 23), at(23, 23)), 7)  # week starts at 23:00
        self.assertEqual(labd.night_starts(cfg, at(10, 12), at(17, 12)), 7)
        reset = at(17, 12)
        with tempfile.TemporaryDirectory() as d, mock.patch.object(labd, "PACE", Path(d) / "pace.json"):
            (Path(d) / "pace.json").write_text(json.dumps({"week_reset": reset, "lab_used": 0.0}))
            self.assertEqual(labd.pace(cfg, at(10, 22), [])["allowed"], 0.0)
            self.assertEqual(labd.pace(cfg, at(10, 23, 30), [])["allowed"], 0.1)
            self.assertEqual(labd.pace(cfg, at(12, 15), [])["allowed"], 0.2)
            self.assertEqual(labd.pace(cfg, at(16, 23, 5), [])["allowed"], 0.7)
            (Path(d) / "pace.json").write_text(json.dumps({"week_reset": at(23, 23), "lab_used": 0.0}))
            self.assertEqual(labd.pace(cfg, at(16, 23, 1), [])["allowed"], 0.1)  # the first night at once

    def test_ceiling_backoff_defaults_to_15(self):
        self.assertEqual(labd.ceiling_backoff({}), 15.0)

    def test_probes_require_the_gateways_own_refusal(self):
        for what, _, refusal in labd.PROBES:
            if refusal is not None:
                self.assertTrue(refusal.strip(), what)


def ts(y, mo, d, h, mi=0):
    from datetime import datetime, timezone
    return datetime(y, mo, d, h, mi, tzinfo=timezone.utc).timestamp()


# The week of 2026-12-10 (Thu) 00:00 CET to 2026-12-16 (Wed) 23:00 CET is 22:00Z-22:00Z.
RESET = ts(2026, 12, 16, 22)
PCFG = {**CFG, "timezone": "Europe/Oslo", "active": "Sun 23:00-Fri 23:00", "weekly_share": 0.75,
        "ceiling": "five_hour=0.5,seven_day=0.95",
        "night": {"hours": "23:00-07:00", "limits": "five_hour=1"}}


def usage(t, used, reset=RESET):
    from datetime import datetime, timezone
    return {"event": "usage", "ts": datetime.fromtimestamp(t, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "windows": {"five_hour": 0.1, "seven_day": used}, "resets": {"seven_day": reset}}


class Pace(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.TemporaryDirectory()
        self.p = mock.patch.object(labd, "PACE", Path(self.d.name) / "pace.json")
        self.p.start()

    def tearDown(self):
        self.p.stop()
        self.d.cleanup()

    def test_span(self):
        span = labd.parse_span("Sun 23:00-Fri 23:00")
        tz = labd.tz_of(PCFG)
        self.assertTrue(labd.in_span(span, ts(2026, 12, 11, 12), tz))       # Fri 13:00
        self.assertFalse(labd.in_span(span, ts(2026, 12, 12, 12), tz))      # Sat
        self.assertFalse(labd.in_span(span, ts(2026, 12, 13, 21, 59), tz))  # Sun 22:59
        self.assertTrue(labd.in_span(span, ts(2026, 12, 13, 22), tz))       # Sun 23:00
        for bad in ("Sun 23:00", "Xyz 10:00-Fri 10:00", "Mon 25:00-Fri 10:00", "Mon 10:00-Mon 10:00"):
            with self.assertRaises(labd.LabError, msg=bad):
                labd.parse_span(bad)

    def test_counts_only_close_readings_in_active_hours(self):
        base = ts(2026, 12, 11, 10)
        ev = [usage(base, 0.20), usage(base + 60, 0.21), usage(base + 120, 0.23),
              usage(base + 3 * 3600, 0.30),            # a gap: maybe the user's use
              usage(base + 3 * 3600 + 60, 0.31),
              usage(ts(2026, 12, 12, 12), 0.40),        # Saturday: not the lab's hours
              usage(ts(2026, 12, 12, 12, 1), 0.45)]
        p = labd.pace(PCFG, base + 4 * 3600, ev)
        self.assertAlmostEqual(p["used"], 0.04)
        self.assertEqual(p["week_resets"], RESET)

    def test_pace_line(self):
        # The week starts Wed 23:00; by Fri 23:00 that's 48 of its 120 active hours.
        p = labd.pace(PCFG, ts(2026, 12, 11, 22), [usage(ts(2026, 12, 10, 1), 0.1)])
        total = labd.active_seconds(labd.parse_span(PCFG["active"]), labd.tz_of(PCFG), RESET - labd.WEEK, RESET)
        self.assertAlmostEqual(p["allowed"], 0.75 * 48 * 3600 / total, places=3)
        self.assertAlmostEqual(total, 120 * 3600)
        self.assertEqual(labd.waiting_for(p), "off-hours")  # Fri 23:00: the weekend starts
        p["active"] = True
        self.assertIsNone(labd.waiting_for(p))
        p["used"] = p["allowed"]
        self.assertEqual(labd.waiting_for(p), "pace")

    def test_off_hours_and_unknown_week(self):
        p = labd.pace(PCFG, ts(2026, 12, 12, 12), [])
        self.assertEqual(labd.waiting_for(p), "off-hours")
        self.assertIsNone(p["allowed"])  # no reading yet: runs may start, to get one

    def test_new_week_resets_the_tally(self):
        base = ts(2026, 12, 15, 10)
        labd.pace(PCFG, base + 120, [usage(base, 0.5), usage(base + 60, 0.6)])
        p = labd.pace(PCFG, RESET + 3600, [])
        self.assertEqual(p["used"], 0.0)
        self.assertEqual(p["week_resets"], RESET + labd.WEEK)
        nxt = RESET + 2 * 3600
        p = labd.pace(PCFG, nxt + 61, [usage(nxt, 0.02, RESET + labd.WEEK), usage(nxt + 60, 0.03, RESET + labd.WEEK)])
        self.assertAlmostEqual(p["used"], 0.01)

    def test_readings_without_a_reset_time_are_kept(self):
        base = ts(2026, 12, 11, 10)
        old = [{k: v for k, v in usage(base + i * 60, 0.20 + i / 100).items() if k != "resets"} for i in range(3)]
        labd.pace(PCFG, base + 200, old)
        p = labd.pace(PCFG, base + 300, [usage(base + 240, 0.23)])
        self.assertAlmostEqual(p["used"], 0.03)
        self.assertEqual(p["week_resets"], RESET)

    def test_night_ceiling(self):
        self.assertEqual(labd.current_ceiling(PCFG, ts(2026, 12, 11, 12)), "five_hour=0.5,seven_day=0.95")
        self.assertEqual(labd.current_ceiling(PCFG, ts(2026, 12, 11, 23)), "five_hour=1,seven_day=0.95")
        self.assertEqual(labd.night_env(PCFG), "23:00-07:00,Europe/Oslo,five_hour=1")

    def test_ceiling_until_from_the_last_reading(self):
        day = ts(2026, 12, 11, 15)  # 16:00 in Oslo: 5-hour limit 50%
        reset5 = day + 3 * 3600
        ev = [{"event": "usage", "ts": "x", "windows": {"five_hour": 0.57, "seven_day": 0.3},
               "resets": {"five_hour": reset5, "seven_day": RESET}}]
        self.assertEqual(labd.ceiling_until(PCFG, day, ev), reset5)
        self.assertIsNone(labd.ceiling_until(PCFG, reset5 + 1, ev))          # it reset
        self.assertIsNone(labd.ceiling_until(PCFG, ts(2026, 12, 11, 22, 30), [
            {**ev[0], "resets": {"five_hour": ts(2026, 12, 12, 1), "seven_day": RESET}}]))  # night: 100%
        ev[0]["windows"]["seven_day"] = 0.96
        self.assertEqual(labd.ceiling_until(PCFG, reset5 + 1, ev), RESET)
        self.assertIsNone(labd.ceiling_until(PCFG, day, [{"event": "usage", "windows": {"five_hour": 0.9}}]))

    def test_tick_waits_on_pace(self):
        with mock.patch.object(labd, "STOPPED", Path(self.d.name) / "stopped"), \
                mock.patch.object(labd, "config", return_value=PCFG), \
                mock.patch.object(labd, "start_gateway"), mock.patch.object(labd, "harvest"), \
                mock.patch.object(labd, "locked", return_value=False), \
                mock.patch.object(labd, "recently_at_ceiling", return_value=False), \
                mock.patch.object(labd, "ceiling_until", return_value=None), \
                mock.patch.object(labd, "running_runs", return_value=[]), \
                mock.patch.object(labd, "start_run") as start:
            for why, n in (("pace", 0), ("off-hours", 0), (None, 1)):
                start.reset_mock()
                with mock.patch.object(labd, "pace", return_value={"used": 0.3, "allowed": 0.2}), \
                        mock.patch.object(labd, "waiting_for", return_value=why), \
                        mock.patch.object(labd, "log"):
                    labd.cmd_tick(None)
                self.assertEqual(start.call_count, n, why)


class WeekendSummary(unittest.TestCase):
    CFG = {**PCFG, "summary": "Fri 21:00-Sat 12:00"}
    FRI_2130 = ts(2026, 12, 11, 20, 30)

    def setUp(self):
        self.d = tempfile.TemporaryDirectory()
        root = Path(self.d.name)
        (root / "runs").mkdir()
        self.patches = [mock.patch.object(labd, "SUMMARY", root / "summary.json"),
                        mock.patch.object(labd, "STATE", root),
                        mock.patch.object(labd, "PACE", root / "pace.json")]
        for pt in self.patches:
            pt.start()
        self.root = root

    def tearDown(self):
        for pt in self.patches:
            pt.stop()
        self.d.cleanup()

    def finish(self, name, ok):
        (self.root / "runs" / f"{name}.jsonl").write_text(
            '{"type":"system"}\n' + json.dumps({"type": "result", "subtype": "success" if ok else "error_max_turns",
                                                 "is_error": not ok}) + "\n")

    def record(self, *runs, done=False):
        (self.root / "summary.json").write_text(json.dumps(
            {"week": labd.summary_week(self.CFG, self.FRI_2130), "runs": list(runs), "done": done}))

    def test_due_only_in_its_span(self):
        self.assertTrue(labd.summary_due(self.CFG, self.FRI_2130))
        self.assertFalse(labd.summary_due(self.CFG, ts(2026, 12, 11, 19)))   # Fri 20:00
        self.assertFalse(labd.summary_due(self.CFG, ts(2026, 12, 12, 11)))   # Sat 12:00
        self.assertFalse(labd.summary_due(PCFG, self.FRI_2130))              # not configured

    def test_once_a_week_with_retries(self):
        self.record("lab-run-a")
        self.assertFalse(labd.summary_due(self.CFG, self.FRI_2130))  # still running
        self.finish("lab-run-a", ok=False)
        self.assertTrue(labd.summary_due(self.CFG, self.FRI_2130))   # failed: try again
        self.record("lab-run-a", "lab-run-b")
        self.finish("lab-run-b", ok=True)
        self.assertFalse(labd.summary_due(self.CFG, self.FRI_2130))  # written
        self.record("a", "b", "c")
        for n in "abc":
            self.finish(n, ok=False)
        self.assertFalse(labd.summary_due(self.CFG, self.FRI_2130))  # gave up after 3
        self.assertTrue(labd.summary_due(self.CFG, self.FRI_2130 + labd.WEEK))  # next week

    def test_numbers_and_walls(self):
        now = self.FRI_2130
        ev = [usage(now - 600, 0.30), usage(now - 540, 0.32),
              {"action": "deny", "why": "lab-guard", "host": "api.github.com", "method": "POST",
               "path": "/repos/x/y/forks", "reason": "no forks", "ts": usage(now - 100, 0)["ts"]},
              {"action": "deny", "why": "lab-guard", "host": "api.github.com", "method": "POST",
               "path": "/repos/x/z/forks", "reason": "no forks", "ts": usage(now - 50, 0)["ts"]},
              {"action": "deny", "why": "usage-ceiling", "host": "api.anthropic.com", "ts": usage(now - 40, 0)["ts"]},
              {"action": "deny", "why": "host", "host": "old.example", "ts": usage(now - 8 * 86400, 0)["ts"]}]
        walls = labd.week_walls(ev, now)
        self.assertIn("2× lab-guard: POST api.github.com/repos/x/y/forks (no forks)", walls)
        self.assertNotIn("old.example", walls)
        self.assertNotIn("anthropic", walls)
        nums = labd.week_numbers(self.CFG, now, ev)
        self.assertIn("own use of the weekly window: 2%", nums)
        self.assertIn("refused at the usage ceiling: 1", nums)
        self.assertEqual(labd.week_walls([], now), "None.")

    def test_tick_writes_the_summary_first(self):
        with mock.patch.object(labd, "STOPPED", self.root / "stopped"), \
                mock.patch.object(labd, "config", return_value=self.CFG), \
                mock.patch.object(labd, "start_gateway"), mock.patch.object(labd, "harvest"), \
                mock.patch.object(labd, "locked", return_value=False), \
                mock.patch.object(labd, "recently_at_ceiling", return_value=False), \
                mock.patch.object(labd, "summary_due", return_value=True), \
                mock.patch.object(labd, "ceiling_until", return_value=None), \
                mock.patch.object(labd, "start_summary") as summ, mock.patch.object(labd, "start_run") as run:
            with mock.patch.object(labd, "running_runs", return_value=["lab-run-x"]):
                labd.cmd_tick(None)
            summ.assert_not_called()
            with mock.patch.object(labd, "running_runs", return_value=[]):
                labd.cmd_tick(None)
            summ.assert_called_once()
            run.assert_not_called()

    def test_summary_prompt_placeholders(self):
        text = (ROOT / "lab" / "summary-prompt.md").read_text()
        for ph in ("{week}", "{numbers}", "{walls}"):
            self.assertIn(ph, text)
        run_prompt = (ROOT / "lab" / "run-prompt.md").read_text()
        for label in ("user-blocker", "weekend-summary"):
            self.assertIn(label, text)
            self.assertIn(label, run_prompt)
        # Only the summary asks the user for anything (runs remove the old label).
        self.assertNotIn("user-test", text)
        self.assertIn("Don't @-mention them", run_prompt)


class Sync(unittest.TestCase):
    def test_run_summary(self):
        text = "\n".join([
            json.dumps({"type": "system", "subtype": "init"}),
            json.dumps({"type": "assistant", "message": {"content": []}}),
            json.dumps({"type": "result", "subtype": "success", "result": "Merged #6", "duration_ms": 900,
                        "num_turns": 4}),
        ])
        self.assertEqual(lab.run_summary(text),
                         {"result": "Merged #6", "ok": True, "quota": False, "duration_ms": 900, "turns": 4})
        refused = json.dumps({"type": "result", "subtype": "success", "is_error": True, "api_error_status": 429,
                              "result": "API Error · lab gateway: the lab's share of the subscription is used up"})
        self.assertTrue(lab.run_summary(refused)["quota"])
        long = json.dumps({"type": "result", "subtype": "success", "result": "Start. " + "x" * 5000})
        self.assertTrue(lab.run_summary(long)["result"].startswith("Start. "))
        self.assertEqual(lab.run_summary("not json\n{broken"), {})

    def test_github_activity_lists_what_the_lab_asks(self):
        repos = [{"name": "bike", "pushed_at": "2026-12-11T10:00:00Z", "html_url": "https://github.com/BooperLab/bike", "private": True}]
        recent = {"items": []}
        asked = {"items": [
            {"number": 4, "title": "Try the crosshair", "repository_url": "https://api.github.com/repos/BooperLab/bike",
             "labels": [{"name": "user-test"}], "updated_at": "2026-12-11T12:00:00Z", "html_url": "https://github.com/BooperLab/bike/issues/4"},
            {"number": 9, "title": "Weekend summary: week 2026-W50", "repository_url": "https://api.github.com/repos/BooperLab/lab",
             "labels": [{"name": "weekend-summary"}, {"name": "user-test"}], "updated_at": "2026-12-11T21:00:00Z",
             "html_url": "https://github.com/BooperLab/lab/issues/9"},
            {"number": 5, "title": "unlabelled", "repository_url": "x", "labels": [], "html_url": "y"}]}
        calls = []

        def fake(cmd, **_):
            calls.append(cmd)
            q = next((a for a in cmd if a.startswith("q=")), "")
            return done(json.dumps(repos if "orgs/" in " ".join(cmd) else asked if "label:" in q else recent))
        with tempfile.TemporaryDirectory() as d:
            (Path(d) / "config.json").write_text('{"org": "BooperLab"}')
            with mock.patch.object(lab, "LAB_HOME", Path(d)), mock.patch.object(lab, "run", side_effect=fake):
                out = lab.github_activity()
        self.assertEqual([(a["kind"], a["number"]) for a in out["asks"]], [("weekend-summary", 9)])
        self.assertIn("q=org:BooperLab is:open label:weekend-summary", calls[-1])

    def test_with_limits(self):
        cfg = {"org": "BooperLab", "ceiling": "five_hour=0.5,seven_day=0.95", "weekly_share": 0.75,
               "night": {"hours": "23:00-07:00", "limits": "five_hour=1"}}
        out = lab.with_limits(cfg, {"five_hour": 0.4, "night_five_hour": 0.9, "weekly_share": 0.6})
        self.assertEqual(out["ceiling"], "five_hour=0.4,seven_day=0.95")
        self.assertEqual(out["night"], {"hours": "23:00-07:00", "limits": "five_hour=0.9"})
        self.assertEqual(out["weekly_share"], 0.6)
        self.assertEqual(cfg["ceiling"], "five_hour=0.5,seven_day=0.95")  # not changed in place
        self.assertEqual(lab.with_limits(cfg, {"seven_day": 0.333})["ceiling"], "five_hour=0.5,seven_day=0.33")
        for bad in ({}, [], {"five_hour": 0}, {"five_hour": 1.5}, {"five_hour": "0.5"}, {"five_hour": True},
                    {"org": 1}, {"max_runs": 0.5}, {"five_hour": float("nan")}):
            with self.assertRaises(lab.LabError, msg=bad):
                lab.with_limits(cfg, bad)
        with self.assertRaises(lab.LabError):
            lab.with_limits({"ceiling": "five_hour=0.5,seven_day=0.95"}, {"night_five_hour": 1})

    def test_a_limits_request_saves_the_config_and_tells_the_gateway(self):
        with tempfile.TemporaryDirectory() as d:
            home, lab_dir = Path(d) / "home", Path(d) / "wb"
            home.mkdir()
            (home / "config.json").write_text(json.dumps({"org": "BooperLab", "ceiling": "five_hour=0.5,seven_day=0.95"}))
            (lab_dir / "requests").mkdir(parents=True)
            rid = "0123456789abcdef"
            (lab_dir / "requests" / f"{rid}.json").write_text('{"action": "limits", "limits": {"five_hour": 0.3}}')
            with mock.patch.object(lab, "LAB_HOME", home), \
                 mock.patch.object(lab, "write_root_file") as root, \
                 mock.patch.object(lab, "labd", return_value=done("usage limits changed")) as call:
                lab.handle_requests(lab_dir)
            self.assertEqual(json.loads((home / "config.json").read_text())["ceiling"], "five_hour=0.3,seven_day=0.95")
            self.assertEqual(root.call_args.args[0], "/etc/lab/config.json")
            self.assertEqual(call.call_args.args[0], "limits")
            result = json.loads((lab_dir / "results" / f"{rid}.json").read_text())
            self.assertTrue(result["ok"])
            # A bad one changes nothing.
            (lab_dir / "requests" / f"{rid}.json").write_text('{"action": "limits", "limits": {"five_hour": 3}}')
            with mock.patch.object(lab, "LAB_HOME", home), mock.patch.object(lab, "write_root_file") as root:
                lab.handle_requests(lab_dir)
            root.assert_not_called()
            self.assertFalse(json.loads((lab_dir / "results" / f"{rid}.json").read_text())["ok"])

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


BOOK = ("The ancient wyrm coils around the burning tower while the party argues "
        "about whether the lever opens the portcullis or floods the lower vault, "
        "and every minute they wait the cultists below finish another verse of the ritual "
        "that will wake the drowned god beneath the harbour of the city.")
SHARED = ("Each creature in a twenty foot radius sphere centered on that point must make "
          "a Dexterity saving throw taking eight d six fire damage on a failed save or half "
          "as much damage on a successful one and flammable objects in the area ignite.")


class Library(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.TemporaryDirectory()
        home = Path(self.d.name)
        self.patches = [mock.patch.object(lab, "LAB_HOME", home),
                        mock.patch.object(lab, "LIBRARY", home / "library"),
                        mock.patch.object(lab, "SCAN_HOME", home / "scan"),
                        mock.patch.object(lab, "require_running"),
                        mock.patch.object(lab, "vm_library_put"),
                        mock.patch.object(lab, "vm_library_remove")]
        for p in self.patches:
            p.start()
        (home / "config.json").write_text('{"org": "BooperLab"}')
        self.home = home

    def tearDown(self):
        for p in self.patches:
            p.stop()
        self.d.cleanup()

    def add(self, name, text, **kw):
        src = self.home / f"src-{name}"
        src.write_text(text)
        args = SimpleNamespace(action="add", file=str(src), name=name, title=None, open=None)
        for k, v in kw.items():
            setattr(args, k, v)
        lab.cmd_library(args)

    def test_add_list_remove(self):
        self.add("book.md", BOOK + " " + SHARED, title="My book")
        self.add("srd.md", SHARED, open="CC-BY-4.0")
        files = lab.read_library()
        self.assertEqual([(f["name"], f["open"], f["license"]) for f in files],
                         [("book.md", False, "own copy"), ("srd.md", True, "CC-BY-4.0")])
        self.assertEqual(lab.vm_library_put.call_args.args[0], "index.json")
        lab.cmd_library(SimpleNamespace(action="remove", file="srd.md"))
        self.assertEqual([f["name"] for f in lab.read_library()], ["book.md"])
        self.assertFalse((self.home / "library" / "srd.md").exists())
        lab.vm_library_remove.assert_called_with(["srd.md"])

    def test_names_are_checked(self):
        for bad in ("../x", ".hidden", "index.json", "a b", "x.new"):
            with self.assertRaises(lab.LabError, msg=bad):
                lab.cmd_library(SimpleNamespace(action="add", file=__file__, name=bad, title=None, open=None))
        self.assertEqual(lab.read_library(), [])

    def test_pdfs_need_pdftotext(self):
        with mock.patch.object(lab, "run", side_effect=FileNotFoundError):
            with self.assertRaisesRegex(lab.LabError, "poppler"):
                self.add("book.pdf", "%PDF-1.7")

    def test_fingerprints_leave_out_open_text(self):
        self.add("srd.md", SHARED, open="CC-BY-4.0")
        self.assertIsNone(lab.fingerprint_key(lab.read_library()))  # nothing of the user's own
        self.add("book.md", BOOK + " " + SHARED)
        fp = lab.fingerprints(lab.read_library())
        self.assertEqual(lab.matches(SHARED, fp), 0)
        # Case, punctuation, line breaks and hyphenation don't hide a copy.
        copied = BOOK.upper().replace(" the ", "\n the ").replace("portcullis", "port-\ncullis")
        self.assertGreaterEqual(lab.matches(f'{{"description": "{copied}"}}', fp), lab.MIN_MATCHES)
        self.assertLess(lab.matches(" ".join(BOOK.split()[:13]), fp), lab.MIN_MATCHES)
        self.assertEqual(lab.fingerprints(lab.read_library()), fp)  # from the cache

    def test_parse_log(self):
        out = ("\0" + "a" * 40 + "\nAdd rules\n\nlong body\n\n"
               "diff --git a/data/x.json b/data/x.json\n--- a/data/x.json\n+++ b/data/x.json\n"
               "@@ -0,0 +1,2 @@\n+one\n+two\n-gone\n"
               "\0" + "b" * 40 + "\nSecond\n\n")
        got = list(lab.parse_log(out.splitlines(keepends=True)))
        self.assertEqual([(s[:1], p) for s, p, _ in got],
                         [("a", "(commit message)"), ("a", "data/x.json"), ("b", "(commit message)")])
        self.assertEqual(got[1][2], "one\ntwo")

    def test_scan_reports_issues_and_rescans_when_the_library_changes(self):
        self.add("book.md", BOOK)
        issue = {"number": 7, "title": "Rules", "body": BOOK, "html_url": "https://github.com/BooperLab/game/issues/7"}
        pages = {"orgs/BooperLab/repos?per_page=100": [{"name": "game"}],
                 "repos/BooperLab/game/issues?state=all&per_page=100": [issue]}
        seen = []

        def gh(path):
            seen.append(path)
            return pages.get(path.split("&since=")[0], [])
        with mock.patch.object(lab, "gh_pages", side_effect=gh), \
             mock.patch.object(lab, "git_mirror", return_value=Path("/nonexistent")), \
             mock.patch.object(lab, "scan_git", return_value=([], ["c" * 40])):
            rep = lab.scan(now=1_800_000_000)
            self.assertEqual([(h["where"], h["ref"]) for h in rep["hits"]], [("issue or PR", "7")])
            self.assertFalse(lab.scan_due(1_800_000_000 + 60))
            self.assertTrue(lab.scan_due(1_800_000_000 + lab.SCAN_EVERY))
            lab.scan(now=1_800_000_100)
            self.assertIn("&since=", seen[-1])
            self.assertEqual(len(lab.last_report()["hits"]), 1)  # the same finding once
            self.add("other.md", SHARED)
            self.assertTrue(lab.scan_due(1_800_000_200))
            lab.scan(now=1_800_000_200)
            self.assertNotIn("&since=", seen[-1])  # new text to look for: everything again
        lab.cmd_scan(SimpleNamespace(clear=True))
        self.assertEqual(lab.last_report()["hits"], [])


class LabdLibrary(unittest.TestCase):
    def test_runs_mount_the_library_read_only_when_there_is_one(self):
        with tempfile.TemporaryDirectory() as d, mock.patch.object(labd, "lab_uid", return_value=1000):
            with mock.patch.object(labd, "LIBRARY", Path(d) / "missing"):
                self.assertNotIn("/library", " ".join(labd.run_args(CFG, "lab-run-x")))
            with mock.patch.object(labd, "LIBRARY", Path(d)):
                args = labd.run_args(CFG, "lab-run-x")
        self.assertIn(f"{d}:/library:ro", args)
        self.assertEqual(args[-1], labd.RUN_IMAGE)

    def test_prompt_lists_the_library_and_its_rules(self):
        self.assertEqual(labd.library_prompt([]), "")
        text = labd.library_prompt([
            {"name": "phb.pdf", "text": "phb.pdf.txt", "title": "Player's Handbook", "open": False},
            {"name": "srd.pdf", "text": "srd.pdf.txt", "open": True, "license": "CC-BY-4.0"}])
        self.assertIn("`/library/phb.pdf` (text: `/library/phb.pdf.txt`): Player's Handbook. The user's own copy", text)
        self.assertIn("Openly licensed (CC-BY-4.0)", text)
        self.assertIn("never put their text", text)
        self.assertIn("/var/lib/lab-library", text)
        with tempfile.TemporaryDirectory() as d, mock.patch.object(labd, "LIBRARY", Path(d)):
            self.assertEqual(labd.library_index(), [])
            (Path(d) / "index.json").write_text('{"files": [{"name": "a.md"}, "junk", {"name": 3}]}')
            self.assertEqual(labd.library_index(), [{"name": "a.md"}])

    def test_open_data_hosts_are_allowed(self):
        self.assertIn("api.open5e.com", labd.ALLOW)
        self.assertIn("game-icons.net", labd.ALLOW)


TIERS = {**CFG, "model": "sonnet", "tiers": {"light": "haiku", "standard": "sonnet", "heavy": "opus"}}


class Tiers(unittest.TestCase):
    def _state(self, d: str):
        return mock.patch.multiple(labd, STATE=Path(d), NEXT=Path(d) / "next.json")

    def _collected(self, d: str, name: str, result: str) -> None:
        (Path(d) / "runs").mkdir(exist_ok=True)
        (Path(d) / "runs" / f"{name}.jsonl").write_text("\n".join([
            json.dumps({"type": "system", "subtype": "init", "model": "claude-sonnet-5-5"}),
            json.dumps({"type": "result", "subtype": "success", "result": result})]))

    def test_tiers_keep_only_valid_entries(self):
        self.assertEqual(labd.tiers(CFG), {})
        self.assertEqual(labd.tiers({**CFG, "tiers": {"light": "haiku", "Bad Name": "x", "heavy": "opus; rm",
                                                      "ok": 3}}), {"light": "haiku"})
        with self.assertRaises(labd.LabError):
            labd.tier_model(TIERS, "huge")

    def test_issue_url_stays_in_the_org(self):
        url = "https://github.com/BooperLab/tabletop/issues/20"
        self.assertEqual(labd.issue_url(TIERS, "BooperLab/tabletop#20"), url)
        self.assertEqual(labd.issue_url(TIERS, url), url)
        self.assertEqual(labd.issue_url(TIERS, "booperlab/tabletop#20"), url)
        for bad in ("Other/tabletop#20", "BooperLab/..#2", "BooperLab/tabletop", "BooperLab/t#20 extra",
                    "https://evil.com/BooperLab/t/issues/1"):
            self.assertIsNone(labd.issue_url(TIERS, bad), bad)

    def test_handoff_is_read_from_the_last_lines(self):
        with tempfile.TemporaryDirectory() as d, self._state(d), mock.patch.object(labd, "log"):
            self._collected(d, "lab-run-a", "Did the schema.\n\n`NEXT: light BooperLab/tabletop#20`")
            h = labd.read_handoff(TIERS, "lab-run-a")
            self.assertEqual((h["tier"], h["issue"], h["from"]),
                             ("light", "https://github.com/BooperLab/tabletop/issues/20", "lab-run-a"))
            self.assertIsNone(labd.read_handoff(CFG, "lab-run-a"))  # no tiers configured
            self._collected(d, "lab-run-b", "NEXT: huge BooperLab/tabletop#20")
            self.assertIsNone(labd.read_handoff(TIERS, "lab-run-b"))
            self._collected(d, "lab-run-c", "NEXT: heavy Elsewhere/repo#1")
            self.assertIsNone(labd.read_handoff(TIERS, "lab-run-c"))
            self._collected(d, "lab-run-d", "NEXT: heavy BooperLab/tabletop#1\n" + "more\n" * 10)
            self.assertIsNone(labd.read_handoff(TIERS, "lab-run-d"))  # not at the end
            self.assertIsNone(labd.read_handoff(TIERS, "lab-run-missing"))

    def test_start_run_uses_the_tier_model_and_records_it(self):
        with tempfile.TemporaryDirectory() as d, self._state(d), \
                mock.patch.object(labd, "prompt", return_value="P") as prompt, \
                mock.patch.object(labd, "run_args", return_value=["podman", "run"]), \
                mock.patch.object(labd, "as_lab") as as_lab, mock.patch.object(labd, "log"):
            name = labd.start_run(TIERS, "T", tier="light", issue="https://github.com/BooperLab/t/issues/1")
            cmd = as_lab.call_args.args
            self.assertEqual(cmd[cmd.index("--model") + 1], "haiku")
            prompt.assert_called_with(TIERS, "haiku", "light")
            meta = json.loads((Path(d) / "runs" / f"{name}.meta.json").read_text())
            self.assertEqual(meta, {"model": "haiku", "tier": "light",
                                    "issue": "https://github.com/BooperLab/t/issues/1"})
            labd.start_run(TIERS)
            cmd = as_lab.call_args.args
            self.assertEqual(cmd[cmd.index("--model") + 1], "sonnet")

    def test_start_next_takes_the_handoff_once(self):
        with tempfile.TemporaryDirectory() as d, self._state(d), \
                mock.patch.object(labd, "start_run", return_value="r") as start:
            labd.write_next({"tier": "heavy", "issue": "https://github.com/BooperLab/t/issues/4"})
            self.assertTrue(labd.pending_handoff(TIERS))
            labd.start_next(TIERS)
            self.assertEqual(start.call_args.kwargs, {"tier": "heavy", "issue": "https://github.com/BooperLab/t/issues/4"})
            self.assertIn("issues/4", start.call_args.args[1])
            labd.start_next(TIERS)
            self.assertEqual(start.call_args.args, (TIERS,))  # used up: picks its own work
            # A hand-off whose tier the user has since removed is dropped.
            labd.write_next({"tier": "heavy", "issue": "https://github.com/BooperLab/t/issues/4"})
            self.assertIsNone(labd.pending_handoff({**TIERS, "tiers": {"light": "haiku"}}))
            labd.write_next({"tier": "heavy", "issue": "https://github.com/Other/t/issues/4"})
            self.assertIsNone(labd.pending_handoff(TIERS))

    def test_harvest_keeps_the_handoff(self):
        with tempfile.TemporaryDirectory() as d, self._state(d), mock.patch.object(labd, "log"):
            (Path(d) / "runs").mkdir()
            out = json.dumps({"type": "result", "subtype": "success", "result": "x\nNEXT: standard BooperLab/bike#3"})

            def fake(*args, **kw):
                if "ps" in args:
                    return done("lab-run-z\n")
                if "logs" in args:
                    return done(out)
                return done()
            with mock.patch.object(labd, "as_lab", side_effect=fake):
                labd.harvest(TIERS)
            self.assertEqual(labd.pending_handoff(TIERS)["issue"], "https://github.com/BooperLab/bike/issues/3")

    def test_prompt_explains_tiers_only_when_set(self):
        self.assertEqual(labd.tiers_prompt(CFG, "sonnet", None), "")
        text = labd.tiers_prompt(TIERS, "haiku", "light")
        self.assertIn("the light tier (haiku)", text)
        self.assertIn("`heavy` (opus)", text)
        self.assertIn("NEXT: <tier> <org>/<repo>#<number>", text)

    def test_run_command_checks_tier_and_issue(self):
        with tempfile.TemporaryDirectory() as d, mock.patch.object(labd, "STOPPED", Path(d) / "stopped"), \
                mock.patch.object(labd, "config", return_value=TIERS), mock.patch.object(labd, "start_gateway"), \
                mock.patch.object(labd, "start_run", return_value="r") as start:
            with self.assertRaises(labd.LabError):
                labd.cmd_run(SimpleNamespace(tier=None, issue="BooperLab/t#1"))
            with self.assertRaises(labd.LabError):
                labd.cmd_run(SimpleNamespace(tier="huge", issue=None))
            with self.assertRaises(labd.LabError):
                labd.cmd_run(SimpleNamespace(tier="light", issue="Other/t#1"))
            start.assert_not_called()
            labd.cmd_run(SimpleNamespace(tier="light", issue="BooperLab/t#1"))
            self.assertEqual(start.call_args.kwargs["issue"], "https://github.com/BooperLab/t/issues/1")
            labd.cmd_run(SimpleNamespace(tier=None, issue=None))
            self.assertEqual(start.call_args.kwargs, {"tier": None})

    def test_run_summary_has_the_model(self):
        text = json.dumps({"type": "system", "subtype": "init", "model": "claude-haiku-5-5"})
        self.assertEqual(lab.run_summary(text), {"model": "claude-haiku-5-5"})
