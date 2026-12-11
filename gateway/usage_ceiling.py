"""The lab's usage ceiling on the Claude subscription (autonomous lab plan).

The lab shares the subscription with the gated workbench and the user, so its
gateway refuses model requests while a usage window is at or above the lab's
share. It reads the usage from the model API's own responses: every one
carries ``anthropic-ratelimit-unified-{5h,7d}-utilization`` and ``-reset``
headers. That's how Claude Code gets the readings in its rate_limit_event.

These headers aren't documented, so it fails closed: once a model response
comes back without a reading it can use, it refuses model requests until a
response with one arrives. Responses only come back to allowed requests, so in
that state it lets one request through every UNREADABLE_RETRY seconds.

Before the first reading (after a start) requests are allowed, to get one.
Over the ceiling, requests are refused until the window resets.

The gateway turns it on when it starts (WB_USAGE_CEILING, for example
``five_hour=0.4,seven_day=0.5``). Nothing in the policy can change it.
WB_USAGE_NIGHT optionally sets other limits for some hours of local time,
for example ``23:00-07:00,Europe/Oslo,five_hour=1``: the lab may use more
while the user sleeps.

WB_USAGE_FILE names a file that changes both while the gateway runs (see
parse_usage_file). Only root in the lab VM can write it: labd writes it from
the lab's config, which the user changes from the Mac or the control panel. A
missing or broken file keeps the limits in force.
"""

from __future__ import annotations

import json
import math
import re
import threading
import time
from datetime import datetime
from typing import Callable, Mapping
from zoneinfo import ZoneInfo

WINDOWS = {"five_hour": "5h", "seven_day": "7d"}
HEADER = "anthropic-ratelimit-unified-{}-{}"
UNREADABLE_RETRY = 600.0


def _limit_entries(parts: list[str]) -> dict[str, float]:
    limits: dict[str, float] = {}
    for part in parts:
        name, sep, value = part.strip().partition("=")
        if not sep or name not in WINDOWS or name in limits:
            raise ValueError(f"bad usage ceiling entry {part!r}")
        v = float(value)
        if not math.isfinite(v) or not 0 < v <= 1:
            raise ValueError(f"usage ceiling for {name} must be in (0, 1]")
        limits[name] = v
    return limits


def parse_limits(text: str) -> dict[str, float]:
    """``five_hour=0.4,seven_day=0.5`` -> {"five_hour": 0.4, ...}. Both needed."""
    limits = _limit_entries(text.split(","))
    if set(limits) != set(WINDOWS):
        raise ValueError(f"the usage ceiling needs {', '.join(WINDOWS)}")
    return limits


class Night:
    """Hours of local time with other limits: ``23:00-07:00,Europe/Oslo,five_hour=1``.

    The hours may wrap past midnight. Windows not named keep the day's limit.
    """

    def __init__(self, text: str):
        parts = [p.strip() for p in text.split(",")]
        if len(parts) < 3:
            raise ValueError(f"bad night setting {text!r}: want HH:MM-HH:MM,Zone,window=limit")
        m = re.fullmatch(r"([01]\d|2[0-3]):([0-5]\d)-([01]\d|2[0-3]):([0-5]\d)", parts[0])
        if not m:
            raise ValueError(f"bad night hours {parts[0]!r}")
        h1, m1, h2, m2 = map(int, m.groups())
        self.start, self.end = h1 * 60 + m1, h2 * 60 + m2
        if self.start == self.end:
            raise ValueError("night hours must not be empty")
        self.tz = ZoneInfo(parts[1])
        self.limits = _limit_entries(parts[2:])

    def active(self, ts: float) -> bool:
        t = datetime.fromtimestamp(ts, self.tz)
        m = t.hour * 60 + t.minute
        if self.start < self.end:
            return self.start <= m < self.end
        return m >= self.start or m < self.end


def read_headers(headers: Mapping[str, str]) -> dict[str, tuple[float, float]] | None:
    """{window: (used, resets_at)} from a model response, or None if unusable."""
    out: dict[str, tuple[float, float]] = {}
    for name, short in WINDOWS.items():
        try:
            used = float(headers[HEADER.format(short, "utilization")])
            reset = float(headers[HEADER.format(short, "reset")])
        except (KeyError, ValueError, TypeError):
            return None
        if not (math.isfinite(used) and 0 <= used <= 10
                and math.isfinite(reset) and 0 < reset < 10**11):
            return None
        out[name] = (used, reset)
    return out


def parse_usage_file(raw: bytes) -> tuple[dict[str, float], "Night | None"]:
    """``{"ceiling": "five_hour=0.5,seven_day=0.95", "night": "23:00-07:00,Europe/Oslo,five_hour=1"}``.

    ``night`` may be null or left out: no night limits."""
    doc = json.loads(raw)
    if not isinstance(doc, dict) or set(doc) - {"ceiling", "night"}:
        raise ValueError("want an object with ceiling and night")
    if not isinstance(doc.get("ceiling"), str):
        raise ValueError("ceiling must be a string")
    night = doc.get("night")
    if night is not None and not isinstance(night, str):
        raise ValueError("night must be a string or null")
    return parse_limits(doc["ceiling"]), Night(night) if night else None


class UsageCeiling:
    def __init__(self, limits: dict[str, float], clock: Callable[[], float] = time.time,
                 night: Night | None = None):
        self.limits = limits
        self.night = night
        self.clock = clock
        self.reading: dict[str, tuple[float, float]] | None = None
        self.read_at: float | None = None
        self.unreadable_since: float | None = None
        self._last_try = 0.0
        self._lock = threading.Lock()

    def observe(self, headers: Mapping[str, str]) -> None:
        """Called with the headers of each model API response."""
        reading = read_headers(headers)
        with self._lock:
            if reading is None:
                if self.unreadable_since is None:
                    self.unreadable_since = self.clock()
                return
            self.reading, self.read_at, self.unreadable_since = reading, self.clock(), None

    def set_limits(self, limits: dict[str, float], night: Night | None) -> None:
        with self._lock:
            self.limits, self.night = limits, night

    def limits_at(self, now: float) -> dict[str, float]:
        if self.night and self.night.active(now):
            return {**self.limits, **self.night.limits}
        return self.limits

    def refusal(self) -> str | None:
        """Why a model request must wait now, or None to send it."""
        now = self.clock()
        limits = self.limits_at(now)
        with self._lock:
            if self.unreadable_since is not None:
                if now - self._last_try >= UNREADABLE_RETRY:
                    self._last_try = now
                    return None  # one try, to see whether readings are back
                return ("the subscription's usage can't be read from the model API's "
                        "responses, so the lab's usage ceiling can't be checked")
            if self.reading is None:
                return None
            for name, (used, reset) in self.reading.items():
                if used >= limits[name] and reset > now:
                    wait = max(1, int(reset - now))
                    return (f"the lab's share of the subscription is used up: the "
                            f"{name.replace('_', '-')} window is at {used:.0%} of its limit, "
                            f"and the lab stops at {limits[name]:.0%}. It resets in "
                            f"about {wait // 60} minutes")
            return None

    def status(self) -> dict:
        with self._lock:
            now = self.clock()
            return {"limits": self.limits_at(now),
                    "night": bool(self.night and self.night.active(now)),
                    "read_at": self.read_at,
                    "unreadable_since": self.unreadable_since,
                    "windows": {k: {"used": u, "resets_at": r}
                                for k, (u, r) in (self.reading or {}).items()}}
