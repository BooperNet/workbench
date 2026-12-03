"""Values that must never be sent. A match locks the workbench at once.

``/etc/gateway/decoys.json`` (written by wb): {"version": 1, "needles": [...]}.
"""

from __future__ import annotations

import json
import re
from typing import Iterable, Mapping

DEFAULT_PATH = "/etc/gateway/decoys.json"
# Long and random, so they never turn up by chance.
NEEDLE = re.compile(r"[A-Za-z0-9]{24,200}")


def parse(raw: bytes) -> tuple[bytes, ...]:
    """The needles in a decoys file. Raises ValueError if it isn't valid."""
    doc = json.loads(raw)
    if not isinstance(doc, dict) or doc.get("version") != 1:
        raise ValueError("unknown decoys format")
    needles = doc.get("needles")
    if not isinstance(needles, list) or not needles:
        raise ValueError("no needles")
    out = []
    for n in needles:
        if not isinstance(n, str) or not NEEDLE.fullmatch(n):
            raise ValueError("a needle isn't a long random string")
        out.append(n.encode())
    return tuple(out)


def found(needles: Iterable[bytes], target: str, headers: Mapping[str, str],
          bodies: Iterable[bytes | None]) -> bool:
    """Whether any needle is in the target, any header (Authorization too) or any body.

    The needles are letters and digits only, so URL and JSON escaping can't
    hide them.
    """
    needles = tuple(needles)
    if not needles:
        return False
    texts = [target.encode("utf-8", "replace")]
    texts += [f"{k}: {v}".encode("utf-8", "replace") for k, v in headers.items()]
    texts += [b for b in bodies if b]
    return any(n in t for t in texts for n in needles)
