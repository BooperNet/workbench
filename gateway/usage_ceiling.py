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
"""

from __future__ import annotations

import math
import threading
import time
from typing import Callable, Mapping

WINDOWS = {"five_hour": "5h", "seven_day": "7d"}
HEADER = "anthropic-ratelimit-unified-{}-{}"
UNREADABLE_RETRY = 600.0


def parse_limits(text: str) -> dict[str, float]:
    """``five_hour=0.4,seven_day=0.5`` -> {"five_hour": 0.4, ...}. Both needed."""
    limits: dict[str, float] = {}
    for part in text.split(","):
        name, sep, value = part.strip().partition("=")
        if not sep or name not in WINDOWS or name in limits:
            raise ValueError(f"bad usage ceiling entry {part!r}")
        v = float(value)
        if not math.isfinite(v) or not 0 < v <= 1:
            raise ValueError(f"usage ceiling for {name} must be in (0, 1]")
        limits[name] = v
    if set(limits) != set(WINDOWS):
        raise ValueError(f"the usage ceiling needs {', '.join(WINDOWS)}")
    return limits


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


class UsageCeiling:
    def __init__(self, limits: dict[str, float], clock: Callable[[], float] = time.time):
        self.limits = limits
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

    def refusal(self) -> str | None:
        """Why a model request must wait now, or None to send it."""
        now = self.clock()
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
                if used >= self.limits[name] and reset > now:
                    wait = max(1, int(reset - now))
                    return (f"the lab's share of the subscription is used up: the "
                            f"{name.replace('_', '-')} window is at {used:.0%} of its limit, "
                            f"and the lab stops at {self.limits[name]:.0%}. It resets in "
                            f"about {wait // 60} minutes")
            return None

    def status(self) -> dict:
        with self._lock:
            return {"limits": self.limits, "read_at": self.read_at,
                    "unreadable_since": self.unreadable_since,
                    "windows": {k: {"used": u, "resets_at": r}
                                for k, (u, r) in (self.reading or {}).items()}}
