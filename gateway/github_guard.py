"""Which GitHub writes an agent may make.

This is an allowlist, and it fails closed: a request that isn't a plain read
must match an operation below, and must be fully understood. Names that aren't
listed, bodies that can't be parsed, and encodings that GitHub might read
differently from us are all refused.

It is code rather than policy on purpose. It applies on every GitHub host the
gateway decrypts, in every mode and for every credential, so an old or
incomplete policy can't switch it off. The policy's ``deny`` rules still apply
on top of it.

What it protects: no agent request may change a branch outside ``wb/``, a tag,
or a pull request's merge state. Watch for indirect writes when adding an
operation. "Update branch", for example, writes to the PR's *head* branch, and
the head of a PR can be ``main``.
"""

from __future__ import annotations

import json
import re
from typing import Any, Mapping

# The gateway's repository lookup parses at most this much of a GraphQL body.
# Anything larger is refused, so both always look at the whole request.
MAX_GRAPHQL_BODY = 256 * 1024

# Python's own limit on nested JSON depends on its version and the processor,
# and can be over 100,000. Code that walks the JSON later can't handle that.
MAX_JSON_DEPTH = 100

PUSH_BRANCHES = "wb/"

_REPO = r"/repos/[A-Za-z0-9._-]+/[A-Za-z0-9._-]+"
_N = r"/[0-9]+"

# (method, path). Paths are matched in full and can't contain escapes.
REST_WRITES = [(m, re.compile(_REPO + p)) for m, p in (
    ("POST", r"/pulls"),
    ("PATCH", rf"/pulls{_N}"),
    ("POST", rf"/pulls{_N}/comments"),
    ("POST", rf"/pulls{_N}/comments{_N}/replies"),
    ("POST", r"/issues"),
    ("PATCH", rf"/issues{_N}"),
    ("POST", rf"/issues{_N}/(comments|labels|assignees|sub_issues)"),
    ("POST", rf"/issues{_N}/dependencies/blocked_by"),
)]

GRAPHQL_MUTATIONS = frozenset({
    "createPullRequest", "updatePullRequest", "closePullRequest", "reopenPullRequest",
    "markPullRequestReadyForReview", "convertPullRequestToDraft",
    "createIssue", "updateIssue", "closeIssue", "reopenIssue",
    "addComment", "addPullRequestReviewThreadReply",
    "addLabelsToLabelable", "removeLabelsFromLabelable", "replaceActorsForAssignable",
    "addSubIssue", "addBlockedBy",
})

_GIT_REPO = r"/[A-Za-z0-9._-]+/[A-Za-z0-9._-]+"
_FETCH = re.compile(_GIT_REPO + r"/git-upload-pack")
_PUSH = re.compile(_GIT_REPO + r"/git-receive-pack")

_OID = rb"(?:[0-9a-f]{40}|[0-9a-f]{64})"
_COMMAND = re.compile(rb"(" + _OID + rb") (" + _OID + rb") (refs/[!-~]+)")
_SHALLOW = re.compile(rb"shallow " + _OID)
_BRANCH = re.compile(r"refs/heads/" + re.escape(PUSH_BRANCHES) + r"[A-Za-z0-9][A-Za-z0-9._/-]*")


class Refused(Exception):
    """Why a request isn't allowed. Shown to the agent."""


def is_github(host: str) -> bool:
    return host == "github.com" or host.endswith(".github.com")


def check(method: str, host: str, target: str, headers: Mapping[str, str],
          body: bytes | None) -> str | None:
    """The reason to refuse a request to a GitHub host, or None to allow it.

    ``target`` is the path with its query string. ``body`` is the body exactly
    as sent (not decompressed), or None if it was streamed and can't be read.
    """
    try:
        _check(method.upper(), host, target, headers, body)
    except Refused as e:
        return str(e)
    except RecursionError:
        return "the request is nested too deeply to check"
    return None


def _check(method: str, host: str, target: str, headers: Mapping[str, str],
           body: bytes | None) -> None:
    path, has_query, _ = target.partition("?")
    if any(h in headers for h in ("x-http-method-override", "x-http-method", "x-method-override")):
        raise Refused("method override headers are not allowed")
    if host == "api.github.com" and path == "/graphql" and method == "POST":
        if has_query:
            raise Refused("GraphQL requests can't have a query string")
        _check_graphql(headers, body)
        return
    if method in ("GET", "HEAD"):
        # GraphQL is only understood as a POST with a JSON body.
        if host == "api.github.com" and has_query and "graphql" in path.split("/", 2)[1].lower():
            raise Refused("send GraphQL requests as a POST with a JSON body")
        return
    if has_query:
        raise Refused("GitHub writes can't have a query string")
    if host == "github.com" and method == "POST":
        if _FETCH.fullmatch(path):
            return
        if _PUSH.fullmatch(path):
            _check_push(headers, body)
            return
    if host == "api.github.com" and any(
            method == m and p.fullmatch(path) for m, p in REST_WRITES):
        # Also so that leak_check sees the same text as GitHub.
        if _require_plain(headers, body):
            _json(body, "GitHub")
        return
    raise Refused(f"{method} {path} is not one of the GitHub writes agents may make")


def _require_plain(headers: Mapping[str, str], body: bytes | None) -> bytes:
    if body is None:
        raise Refused("the request is too large to check")
    if headers.get("content-encoding", "identity").strip().lower() != "identity":
        raise Refused("compressed GitHub writes can't be checked; send it uncompressed")
    return body


# --------------------------------------------------------------------------
# git push


def push_commands(body: bytes) -> list[tuple[str, bool]]:
    """(ref, is_delete) for each ref update in a git-receive-pack request."""
    out: list[tuple[str, bool]] = []
    pos = 0
    while True:
        size = body[pos:pos + 4]
        if not re.fullmatch(rb"[0-9a-fA-F]{4}", size):
            raise Refused("the push could not be read")
        n = int(size, 16)
        if n == 0:  # flush: the end of the commands, the pack follows
            return out
        if n <= 4 or pos + n > len(body):
            raise Refused("the push could not be read")
        line = body[pos + 4:pos + n].split(b"\0", 1)[0]
        line = line[:-1] if line.endswith(b"\n") else line
        pos += n
        if _SHALLOW.fullmatch(line):
            continue
        m = _COMMAND.fullmatch(line)
        if not m:  # includes signed pushes (push-cert)
            raise Refused("the push could not be read")
        out.append((m.group(3).decode("ascii"), not m.group(2).strip(b"0")))


def _check_push(headers: Mapping[str, str], body: bytes | None) -> None:
    # No commands is fine: git sends a lone flush to test authentication
    # before a large push.
    for ref, is_delete in push_commands(_require_plain(headers, body)):
        if not _BRANCH.fullmatch(ref) or ".." in ref or "//" in ref:
            raise Refused(f"you can only push to {PUSH_BRANCHES}* branches, not {ref}; "
                          f"try `git push origin HEAD:{PUSH_BRANCHES}<name>` and open a PR")
        if is_delete:
            raise Refused("deleting branches is not allowed")


# --------------------------------------------------------------------------
# GraphQL


def _unique(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    # Parsers disagree about which duplicate wins.
    d = dict(pairs)
    if len(d) != len(pairs):
        raise Refused("the request has duplicate JSON keys")
    return d


def _check_depth(doc: Any) -> None:
    level = [doc]  # level by level, not recursive
    for _ in range(MAX_JSON_DEPTH + 1):
        level = [x for v in level if isinstance(v, (dict, list))
                 for x in (v.values() if isinstance(v, dict) else v)]
        if not level:
            return
    raise Refused("the request is nested too deeply to check")


def _json(body: bytes | None, what: str) -> Any:
    try:
        doc = json.loads((body or b"").decode("utf-8"), object_pairs_hook=_unique)
    except ValueError:
        raise Refused(f"the {what} request is not valid JSON") from None
    _check_depth(doc)
    return doc


def _check_graphql(headers: Mapping[str, str], body: bytes | None) -> None:
    body = _require_plain(headers, body)
    if len(body) > MAX_GRAPHQL_BODY:
        raise Refused("the GraphQL request is too large to check")
    # Otherwise the body could be valid JSON and a form with another query.
    if not re.fullmatch(r"application/json(\s*;\s*charset=\"?utf-8\"?)?",
                        headers.get("content-type", "").strip().lower()):
        raise Refused("GraphQL requests need the header Content-Type: application/json")
    doc = _json(body, "GraphQL")
    if not isinstance(doc, dict) or not isinstance(doc.get("query"), str):
        raise Refused("the GraphQL request needs one query")
    if set(doc) - {"query", "variables", "operationName"}:
        raise Refused("GraphQL requests may only have query, variables and operationName")
    for name in mutation_fields(doc["query"]):
        if name not in GRAPHQL_MUTATIONS:
            raise Refused(f"the GraphQL mutation {name} is not one agents may use")


_TOKEN = re.compile(
    r"(?P<skip>[ \t\n,]+|#[^\n]*)"
    r"|(?P<name>[_A-Za-z][_0-9A-Za-z]*)"
    r'|(?P<value>"(?:[^"\\\n]|\\["\\/bfnrtu])*"|-?[0-9][0-9.eE+-]*)'
    r"|(?P<punct>\.\.\.|[!$&()\[\]{}:=@|])"
)
_CLOSE = {"(": ")", "[": "]", "{": "}"}


def _tokens(query: str) -> list[tuple[str, str]]:
    query = query.replace("\r\n", "\n")
    # Parsers disagree about a lone CR ending a comment, and block strings
    # have their own escapes. Neither is needed: long text goes in variables.
    if re.search(r"[\x00-\x08\x0b-\x1f\x7f]", query) or '"""' in query:
        raise Refused("the GraphQL query has control characters or a block string; "
                      "put text in variables")
    out: list[tuple[str, str]] = []
    pos = 0
    while pos < len(query):
        m = _TOKEN.match(query, pos)
        if not m:
            raise Refused("the GraphQL query could not be read")
        pos = m.end()
        if m.lastgroup != "skip":
            out.append((str(m.lastgroup), m.group()))
    return out


class _Reader:
    def __init__(self, tokens: list[tuple[str, str]]) -> None:
        self.tokens, self.i = tokens, 0

    def peek(self) -> tuple[str, str]:
        return self.tokens[self.i] if self.i < len(self.tokens) else ("end", "")

    def next(self) -> tuple[str, str]:
        t = self.peek()
        if t[0] == "end":
            raise Refused("the GraphQL query could not be read")
        self.i += 1
        return t

    def name(self) -> str:
        kind, text = self.next()
        if kind != "name":
            raise Refused("the GraphQL query could not be read "
                          "(mutations can't use fragments at the top level)")
        return text

    def group(self) -> None:
        """Skip a bracketed group, starting at its opening bracket."""
        stack: list[str] = []
        while True:
            kind, text = self.next()
            if kind == "punct" and text in _CLOSE:
                stack.append(_CLOSE[text])
            elif kind == "punct" and text in (")", "]", "}"):
                if not stack or stack.pop() != text:
                    raise Refused("the GraphQL query could not be read")
                if not stack:
                    return

    def skip_if(self, opening: str) -> None:
        if self.peek() == ("punct", opening):
            self.group()

    def directives(self) -> None:
        while self.peek() == ("punct", "@"):
            self.next()
            self.name()
            self.skip_if("(")


def mutation_fields(query: str) -> list[str]:
    """Real names (not aliases) of every top-level field of every mutation."""
    r = _Reader(_tokens(query))
    fields: list[str] = []
    if r.peek()[0] == "end":
        raise Refused("the GraphQL query is empty")
    while r.peek()[0] != "end":
        if r.peek() == ("punct", "{"):  # shorthand for a query
            r.group()
            continue
        kind = r.name()
        if kind not in ("query", "mutation", "subscription", "fragment"):
            raise Refused("the GraphQL query could not be read")
        if kind == "fragment":
            r.name()
            if r.name() != "on":
                raise Refused("the GraphQL query could not be read")
            r.name()
        else:
            if r.peek()[0] == "name":
                r.name()
            r.skip_if("(")
        r.directives()
        if r.peek() != ("punct", "{"):
            raise Refused("the GraphQL query could not be read")
        if kind != "mutation":
            r.group()
            continue
        r.next()
        while r.peek() != ("punct", "}"):
            field = r.name()
            if r.peek() == ("punct", ":"):  # that was an alias
                r.next()
                field = r.name()
            fields.append(field)
            r.skip_if("(")
            r.directives()
            r.skip_if("{")
        r.next()
    return fields
