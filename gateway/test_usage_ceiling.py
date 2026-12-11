"""Tests for the lab's usage ceiling (see usage_ceiling.py)."""

import unittest

import usage_ceiling as uc

NOW = 1_800_000_000.0


def headers(h5=0.1, r5=NOW + 3600, h7=0.1, r7=NOW + 86400, **drop):
    out = {
        "anthropic-ratelimit-unified-5h-utilization": str(h5),
        "anthropic-ratelimit-unified-5h-reset": str(int(r5)),
        "anthropic-ratelimit-unified-7d-utilization": str(h7),
        "anthropic-ratelimit-unified-7d-reset": str(int(r7)),
    }
    for k in drop:
        out.pop(f"anthropic-ratelimit-unified-{k.replace('_', '-')}", None)
    return out


class Limits(unittest.TestCase):
    def test_parse(self):
        self.assertEqual(uc.parse_limits("five_hour=0.4, seven_day=0.5"),
                         {"five_hour": 0.4, "seven_day": 0.5})

    def test_bad(self):
        for text in ("", "five_hour=0.4", "five_hour=0.4,seven_day=0", "five_hour=1.5,seven_day=0.5",
                     "five_hour=nan,seven_day=0.5", "five_hour=0.4,seven_day=0.5,daily=0.1",
                     "five_hour=0.4,five_hour=0.3,seven_day=0.5", "five_hour:0.4,seven_day=0.5"):
            with self.assertRaises(ValueError, msg=text):
                uc.parse_limits(text)


class Ceiling(unittest.TestCase):
    def setUp(self):
        self.now = NOW
        self.c = uc.UsageCeiling({"five_hour": 0.4, "seven_day": 0.5}, clock=lambda: self.now)

    def test_allowed_before_the_first_reading(self):
        self.assertIsNone(self.c.refusal())

    def test_under_the_ceiling(self):
        self.c.observe(headers(h5=0.39, h7=0.49))
        self.assertIsNone(self.c.refusal())

    def test_over_either_window(self):
        self.c.observe(headers(h5=0.4))
        self.assertIn("five-hour", self.c.refusal())
        self.c.observe(headers(h7=0.75))
        why = self.c.refusal()
        self.assertIn("seven-day", why)
        self.assertIn("75%", why)

    def test_until_the_window_resets(self):
        self.c.observe(headers(h5=0.9, r5=NOW + 600))
        self.assertIsNotNone(self.c.refusal())
        self.now = NOW + 601
        self.assertIsNone(self.c.refusal())  # reset: allowed, to get a new reading

    def test_fails_closed_without_a_reading(self):
        self.c.observe(headers(h5=0.1))
        for bad in (headers(**{"5h_utilization": 1}), headers(**{"7d_reset": 1}),
                    headers(h5="lots"), headers(h5=float("nan")), headers(h5=-1),
                    headers(r5=0), {}):
            c = uc.UsageCeiling({"five_hour": 0.4, "seven_day": 0.5}, clock=lambda: self.now)
            c.observe(headers())
            c.observe(bad)
            # One try is let through to see if readings came back, then refused.
            self.assertIsNone(c.refusal(), bad)
            self.assertIn("can't be read", c.refusal(), bad)
            self.now += uc.UNREADABLE_RETRY
            self.assertIsNone(c.refusal(), bad)
            self.assertIsNotNone(c.refusal(), bad)
            # A good reading ends it.
            c.observe(headers())
            self.assertIsNone(c.refusal())
            self.assertIsNone(c.refusal())

    def test_status(self):
        self.c.observe(headers(h5=0.2))
        self.assertEqual(self.c.status()["windows"]["five_hour"]["used"], 0.2)


class NightLimits(unittest.TestCase):
    # 2026-12-11 22:30 UTC is 23:30 in Oslo (CET); 12:00 UTC is 13:00.
    NIGHT_TS = 1_797_028_200.0
    DAY_TS = 1_796_990_400.0

    def setUp(self):
        self.now = self.DAY_TS
        self.c = uc.UsageCeiling({"five_hour": 0.5, "seven_day": 0.95}, clock=lambda: self.now,
                                 night=uc.Night("23:00-07:00,Europe/Oslo,five_hour=1"))

    def test_parse(self):
        n = uc.Night("23:00-07:00, Europe/Oslo, five_hour=1")
        self.assertEqual((n.start, n.end, n.limits), (23 * 60, 7 * 60, {"five_hour": 1.0}))
        for bad in ("23:00-07:00", "23:00-07:00,Europe/Oslo", "24:00-07:00,UTC,five_hour=1",
                    "07:00-07:00,UTC,five_hour=1", "23:00-07:00,Nowhere/City,five_hour=1",
                    "23:00-07:00,UTC,five_hour=2", "23:00-07:00,UTC,hourly=1"):
            with self.assertRaises(Exception, msg=bad):
                uc.Night(bad)

    def test_wraps_midnight_in_local_time(self):
        n = self.c.night
        self.assertTrue(n.active(self.NIGHT_TS))
        self.assertTrue(n.active(self.NIGHT_TS + 7 * 3600))   # 06:30
        self.assertFalse(n.active(self.NIGHT_TS + 8 * 3600))  # 07:30
        self.assertFalse(n.active(self.DAY_TS))

    def test_day_and_night_limits(self):
        r5 = self.NIGHT_TS + 4 * 3600
        self.c.observe(headers(h5=0.7, r5=r5, h7=0.3, r7=self.NIGHT_TS + 86400))
        self.now = self.DAY_TS
        self.assertIn("50%", self.c.refusal())
        self.now = self.NIGHT_TS
        self.assertIsNone(self.c.refusal())
        self.assertEqual(self.c.status()["limits"], {"five_hour": 1.0, "seven_day": 0.95})
        self.assertTrue(self.c.status()["night"])
        self.c.observe(headers(h5=1.0, r5=r5, h7=0.3, r7=self.NIGHT_TS + 86400))
        self.assertIn("100%", self.c.refusal())

    def test_usage_file(self):
        limits, night = uc.parse_usage_file(
            b'{"ceiling": "five_hour=0.4,seven_day=0.9", "night": "22:00-06:00,UTC,five_hour=0.8"}')
        self.assertEqual(limits, {"five_hour": 0.4, "seven_day": 0.9})
        self.assertEqual(night.limits, {"five_hour": 0.8})
        self.assertIsNone(uc.parse_usage_file(b'{"ceiling": "five_hour=0.4,seven_day=0.9", "night": null}')[1])
        for bad in (b"[]", b"{}", b'{"ceiling": "five_hour=0.4"}', b'{"ceiling": "five_hour=0,seven_day=1"}',
                    b'{"ceiling": "five_hour=0.4,seven_day=0.9", "night": 1}',
                    b'{"ceiling": "five_hour=0.4,seven_day=0.9", "other": 1}', b"not json"):
            with self.assertRaises(Exception, msg=bad):
                uc.parse_usage_file(bad)

    def test_set_limits(self):
        self.c.set_limits({"five_hour": 0.3, "seven_day": 0.95}, None)
        self.now = self.NIGHT_TS
        self.assertEqual(self.c.status()["limits"], {"five_hour": 0.3, "seven_day": 0.95})
        self.assertFalse(self.c.status()["night"])


if __name__ == "__main__":
    unittest.main()
