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


if __name__ == "__main__":
    unittest.main()
