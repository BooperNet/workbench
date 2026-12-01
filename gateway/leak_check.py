"""Finds credentials in requests to GitHub, before anything is posted.

This mainly catches accidents. It reads URLs, headers, and the decoded text of
issues, pull requests and comments. It can't see:

- files and commit messages in a push (git compresses them)
- secrets that are split, encrypted or otherwise encoded
- hosts the gateway doesn't decrypt

So keep real secrets out of the workbench where possible. The value that was
found is never returned, logged or shown.
"""

from __future__ import annotations

import json
import re
from typing import Any, Iterator, Mapping
from urllib.parse import unquote_plus

# Specific formats only: long random-looking text, such as commit hashes, is
# normal on GitHub. The lengths leave out examples like "sk-ant-...".
PATTERNS = (
    ("Claude or Anthropic credential", re.compile(r"sk-ant-[A-Za-z0-9]{2,16}-[A-Za-z0-9_-]{20,}")),
    ("GitHub token", re.compile(r"gh[pousr]_[A-Za-z0-9_.-]{20,}|github_pat_[A-Za-z0-9_]{20,}")),
    ("private key", re.compile(
        r"-----BEGIN [A-Z ]*PRIVATE KEY-----(?:\s|\\r|\\n)*[A-Za-z0-9+/=]{20,}")),
    ("Slack token", re.compile(r"xox[abprs]-[A-Za-z0-9-]{20,}")),
    ("npm token", re.compile(r"npm_[A-Za-z0-9]{36}")),
)


def find(text: str) -> str | None:
    """What kind of credential the text seems to contain, if any."""
    for t in {text, unquote_plus(text)} if "%" in text else (text,):
        for kind, pattern in PATTERNS:
            if pattern.search(t):
                return kind
    return None


def _strings(doc: Any) -> Iterator[str]:
    stack = [doc]  # not recursive: the nesting is up to the sender
    while stack:
        v = stack.pop()
        if isinstance(v, str):
            yield v
        elif isinstance(v, dict):
            stack.extend(v.keys())
            stack.extend(v.values())
        elif isinstance(v, list):
            stack.extend(v)


def check(target: str, headers: Mapping[str, str], body: bytes | None) -> str | None:
    """What kind of credential a request seems to contain, if any.

    ``body`` is as sent, or None if it can't be read. JSON is also checked
    decoded, so escapes can't hide a value. github_guard refuses writes that
    can't be read, so they don't need to be handled here.
    """
    texts = [target]
    # Authorization is where a credential belongs.
    texts += [v for k, v in headers.items() if k.lower() != "authorization"]
    if body:
        texts.append(body.decode("latin-1"))
    for t in texts:
        if kind := find(t):
            return kind
    if body and body.lstrip()[:1] in (b"{", b"["):
        try:
            doc = json.loads(body)
        except (ValueError, RecursionError):
            return None
        for t in _strings(doc):
            if kind := find(t):
                return kind
    return None
