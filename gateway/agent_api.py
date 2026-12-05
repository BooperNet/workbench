"""The request API agents use to ask the user for access.

A stateless MCP server (streamable HTTP, JSON responses only) that the gateway
answers itself at ``http://workbench.internal/mcp``. Nothing is forwarded: a
workbench has no network path to the control plane, and it needs no token,
because each workbench has its own gateway.

Agents can only *ask*. Requests are validated, capped and appended to
``/logs/requests.jsonl``; ``wb`` and the control plane read them from there.
The user's decisions come back inside the gateway's policy (``agent``), and
the access itself is ordinary policy. Status reports go to
``/logs/status.jsonl``. Plan proposals (``propose_plan``) are data only and go to
``/logs/proposals.jsonl``; a later one from the same run replaces the earlier.
Job results (``submit_result``) are data only too, in ``/logs/results.jsonl``:
the control plane checks them against the job's own format.
"""

from __future__ import annotations

import ipaddress
import json
import logging
import os
import re
import secrets
import threading
import time
from typing import Any

log = logging.getLogger(__name__)

AGENT_HOST = "workbench.internal"
MCP_PATH = "/mcp"
MAX_BODY = 192 * 1024  # room for a 100 KB proposal, JSON-escaped
MAX_PENDING = 10
MAX_REQUESTS_PER_DAY = 50
MAX_STATUS_PER_DAY = 200
MAX_REASON = 1000
MAX_SHORT = 300
MAX_VALUE = 500
MAX_ISSUES = 40
MAX_PROPOSAL = 100 * 1024
MAX_PROPOSALS_PER_DAY = 20
MAX_RESULT = 100 * 1024
MAX_RESULTS_PER_DAY = 50
MAX_REVISIONS = 5  # propose_plan calls per run
MAX_LIST = 40  # entries in any one list of a proposal
MAX_TEXT = 20000  # a long text: summary, issue body
MAX_OPTION = 200
MIN_OPTIONS, MAX_OPTIONS = 2, 6
# What makes two requests the same, whatever else they say.
SAME = ("kind", "domain", "name", "repo", "permission", "question", "port")

PROTOCOLS = ("2025-11-25", "2025-06-18", "2025-03-26")

HOST_RE = re.compile(r"^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$")
ENV_RE = re.compile(r"^[A-Z_][A-Z0-9_]{0,63}$")
CRED_RE = re.compile(r"^[a-z][a-z0-9-]{1,39}$")
REPO_RE = re.compile(r"^[A-Za-z0-9-]+/[A-Za-z0-9._-]+$")
ISSUE_REF_RE = re.compile(r"^[A-Za-z0-9-]+/[A-Za-z0-9._-]+#[1-9][0-9]{0,8}$")
# Names that resolve inside the host or its networks, never public services.
INTERNAL_SUFFIXES = (".internal", ".local", ".localhost", ".localdomain", ".lan", ".home.arpa")

ACCESS = ("none", "read", "write")
SCOPES = ("contents", "pullRequests", "issues", "actions", "checks")
KEY_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$")
# Things that look like credential values, whatever the field they are in.
TOKEN_RES = (
    re.compile(r"\b(gh[pousr]_|github_pat_|glpat-|sk-|xox[abprs]-|AKIA|ASIA|AIza|npm_|pypi-)"
               r"[A-Za-z0-9_-]{8,}"),
    re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY"),
    re.compile(r"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\."),
    re.compile(r"(?i)\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{20,}"),
)
LONG_RE = re.compile(r"[A-Za-z0-9_-]{40,}")

STATES = ["working", "waiting", "blocked", "done"]


def _schema(props: dict[str, Any], optional: tuple[str, ...] = ()) -> dict[str, Any]:
    return {"type": "object", "properties": props,
            "required": [p for p in props if p not in optional], "additionalProperties": False}


def _text(description: str, limit: int) -> dict[str, Any]:
    return {"type": "string", "description": description, "maxLength": limit}


REASON = _text("Why the task needs it, in one or two sentences. Shown to the user.", MAX_REASON)

TOOLS = [
    {"name": "request_egress",
     "description": "Ask the user to allow network access (HTTPS) to a host the gateway denies.",
     "inputSchema": _schema({
         "domain": _text("Exact host name (preferred), or *.example.com for its subdomains.", 253),
         "reason": REASON})},
    {"name": "list_credentials",
     "description": "List the user's stored credentials (never their values): what each is for, "
                    "and whether it is attached to this workbench and under which variable. "
                    "Look here before request_secret.",
     "inputSchema": _schema({})},
    {"name": "request_secret",
     "description": "Ask the user to attach a credential to this workbench. Use the exact name "
                    "from list_credentials. Only if none fits, suggest a new name; the user "
                    "must then create that credential. Never ask for, or send, a secret value.",
     "inputSchema": _schema({
         "name": _text("Exact name from list_credentials, or a new lower-case name with dashes.",
                       40),
         "scope": _text("The narrowest permissions that are enough.", MAX_SHORT),
         "reason": REASON})},
    {"name": "request_repo",
     "description": "Ask the user for access to another GitHub repository, or for write access "
                    "to one you can only read.",
     "inputSchema": _schema({
         "repo": _text("OWNER/NAME", 140),
         "permission": {"type": "string", "enum": ["read", "write"]},
         "reason": REASON})},
    {"name": "request_variable",
     "description": "Ask the user for a non-secret setting you can't work out yourself, for "
                    "example an account ID or a region, as an environment variable. Never for "
                    "passwords, tokens or keys: use request_secret.",
     "inputSchema": _schema({
         "name": _text("Variable name in UPPER_SNAKE_CASE.", 64),
         "suggested_value": _text("Your best guess, if you have one. The user decides the value.",
                                  MAX_VALUE),
         "reason": REASON}, optional=("suggested_value",))},
    {"name": "request_preview",
     "description": "Ask the user to open a web server you run in this workbench in their own "
                    "browser, at a private preview URL behind their sign-in (WB_PREVIEW_URL), "
                    "for example to show a UI change. Start the server first, listening on "
                    "0.0.0.0 (not localhost) at that port. Only one port is shown at a time.",
     "inputSchema": _schema({
         "port": {"type": "integer", "minimum": 1024, "maximum": 65535,
                  "description": "The port your server listens on."},
         "reason": REASON})},
    {"name": "ask_user",
     "description": "Ask the user to make a decision, with ready-made answers. They pick one or "
                    "write their own. Use it when the choice is really theirs, not for "
                    "confirmation. An answer never gives access: use the request tools for that. "
                    "Never ask for secrets.",
     "inputSchema": _schema({
         "question": _text("One clear question that makes sense on its own.", MAX_REASON),
         "options": {"type": "array", "minItems": MIN_OPTIONS, "maxItems": MAX_OPTIONS,
                     "description": "Different, specific answers, the recommended one first. "
                                    "Don't add 'Other': the user can always write their own.",
                     "items": {"type": "string", "maxLength": MAX_OPTION}},
         "context": _text("What the user needs to know to decide.", MAX_REASON)},
         optional=("context",))},
    {"name": "propose_plan",
     "description": "Hand the user a structured plan proposal: issues with dependencies, the "
                    "workbench setup the plan needs, and what doesn't exist yet. It is only "
                    "data until the user accepts it; it grants nothing. Calling it again "
                    "replaces your earlier proposal. Never put credential values in it. "
                    f"Limits: {MAX_ISSUES} issues, {MAX_PROPOSAL // 1024} KB. Fields: "
                    "issues[] {key, title, body, repo, priority P0|P1|P2, "
                    "dependsOn[] (keys, acyclic; or existing issue refs), phase, replaces (optional: "
                    "the OWNER/NAME#N ref of an existing issue this one edits)}; workbench {grants[] {repo, contents, "
                    "pullRequests, issues, actions, checks: none|read|write}, hosts[], "
                    "credentials[] {name (must exist in list_credentials), envVar}, "
                    "variables[] {name, value}}; needs {credentials[] {name, description, "
                    "hosts[], scope, delivery injected|exposed, reason}, hosts[] {host, "
                    "reason}, manual[] {text, reason}, outside[] {text, reason}}.",
     "inputSchema": _schema({
         "title": _text("Plan title.", MAX_SHORT),
         "summary": _text("Markdown; shown to the user as untrusted text.", MAX_TEXT),
         "issues": {"type": "array", "maxItems": MAX_ISSUES, "items": {"type": "object"}},
         "workbench": {"type": "object"},
         "needs": {"type": "object"},
         "risks": {"type": "array", "maxItems": MAX_LIST, "items": {"type": "string"}},
         "questions": {"type": "array", "maxItems": MAX_LIST, "items": {"type": "string"}}},
         optional=("workbench", "needs", "risks", "questions"))},
    {"name": "submit_result",
     "description": "Job workbenches only: hand in the job's result, in the format its "
                    "instructions give. It is data only and grants nothing. Calling it again "
                    f"replaces your earlier result. Limit: {MAX_RESULT // 1024} KB.",
     "inputSchema": _schema({"result": {"type": "object", "description": "The result."}})},
    {"name": "check_requests",
     "description": "List your requests and questions in this run, with the user's decisions "
                    "and answers.",
     "inputSchema": _schema({})},
    {"name": "report_status",
     "description": "Tell the user what you are doing. This is not a request and gets no answer.",
     "inputSchema": _schema({
         "state": {"type": "string", "enum": STATES},
         "summary": _text("One sentence.", MAX_SHORT)})},
]


class ToolError(Exception):
    """Bad input or a limit; the message goes back to the agent."""


def clean(value: Any, name: str, limit: int) -> str:
    """One bounded string with control characters removed (newlines kept)."""
    if not isinstance(value, str):
        raise ToolError(f"{name} must be a string")
    text = "".join(c for c in value if c == "\n" or c.isprintable()).strip()
    if not text:
        raise ToolError(f"{name} is empty")
    if len(text) > limit:
        raise ToolError(f"{name} is longer than {limit} characters")
    return text


def check_domain(value: Any) -> str:
    host = clean(value, "domain", 253).lower().rstrip(".")
    if not HOST_RE.match(host):
        raise ToolError("domain must be a host name or *.domain, without scheme, port or path")
    bare = host.removeprefix("*.")
    try:
        ipaddress.ip_address(bare)
    except ValueError:
        pass
    else:
        raise ToolError("IP addresses can't be requested; use a host name")
    if ("." + bare).endswith(INTERNAL_SUFFIXES):
        raise ToolError("internal names can't be requested")
    if host.startswith("*.") and bare.count(".") < 1:
        raise ToolError("that wildcard is too broad")
    return host


def _obj(value: Any, name: str, required: tuple[str, ...] = (),
         optional: tuple[str, ...] = ()) -> dict[str, Any]:
    """A JSON object with exactly the allowed keys."""
    if not isinstance(value, dict):
        raise ToolError(f"{name} must be an object")
    for k in value:
        if k not in required and k not in optional:
            raise ToolError(f"unknown key {str(k)[:40]} in {name}")
    for k in required:
        if k not in value:
            raise ToolError(f"{name} needs {k}")
    return value


def _list(value: Any, name: str, limit: int = MAX_LIST) -> list[Any]:
    if not isinstance(value, list):
        raise ToolError(f"{name} must be a list")
    if len(value) > limit:
        raise ToolError(f"{name} has more than {limit} entries")
    return value


def _line(value: Any, name: str, limit: int) -> str:
    text = clean(value, name, limit)
    if "\n" in text:
        raise ToolError(f"{name} must be one line")
    return text


def looks_like_secret(text: str) -> bool:
    if any(r.search(text) for r in TOKEN_RES):
        return True
    return any(re.search(r"[a-z]", m) and re.search(r"[A-Z]", m) and re.search(r"\d", m)
               for m in LONG_RE.findall(text))


PROPOSAL_SECRET = ("the proposal contains something that looks like a credential value; never "
                   "put values in a proposal, only names")
RESULT_SECRET = ("the result contains something that looks like a credential value; don't quote "
                 "it: say what it is and where (file and line)")


def reject_secrets(value: Any, why: str = PROPOSAL_SECRET) -> None:
    if isinstance(value, str):
        if looks_like_secret(value):
            raise ToolError(why)
    elif isinstance(value, list):
        for v in value:
            reject_secrets(v, why)
    elif isinstance(value, dict):
        for v in value.values():
            reject_secrets(v, why)


def find_cycle(deps: dict[str, list[str]]) -> list[str] | None:
    state: dict[str, int] = {}  # 1 on the current path, 2 done

    def visit(k: str, path: list[str]) -> list[str] | None:
        state[k] = 1
        for d in deps[k]:
            if state.get(d) == 1:
                return path[path.index(d):] + [d] if d in path else [k, d]
            if d not in state and (c := visit(d, path + [d])):
                return c
        state[k] = 2
        return None

    for k in deps:
        if k not in state and (c := visit(k, [k])):
            return c
    return None


class AgentApi:
    def __init__(self, log_dir: str = "/logs"):
        self.log_dir = log_dir
        self._lock = threading.Lock()

    # storage ---------------------------------------------------------------

    def _path(self, name: str) -> str:
        return os.path.join(self.log_dir, name)

    def _read(self, name: str) -> list[dict[str, Any]]:
        out = []
        try:
            with open(self._path(name), encoding="utf-8") as f:
                for line in f:
                    try:
                        e = json.loads(line)
                    except ValueError:
                        continue
                    if isinstance(e, dict):
                        out.append(e)
        except FileNotFoundError:
            pass
        return out

    def _append(self, name: str, entry: dict[str, Any]) -> None:
        with open(self._path(name), "a", encoding="utf-8") as f:
            f.write(json.dumps(entry, separators=(",", ":")) + "\n")

    @staticmethod
    def _today(entries: list[dict[str, Any]]) -> int:
        since = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() - 86400))
        return sum(1 for e in entries if str(e.get("ts", "")) >= since)

    # tools -------------------------------------------------------------------

    def _request(self, agent: dict[str, Any], what: dict[str, Any], reason: str) -> str:
        decisions = agent.get("decisions") or {}
        closed = set(agent.get("closed") or []) | set(decisions)
        run = agent.get("run")
        with self._lock:
            asked = [e for e in self._read("requests.jsonl") if e.get("event") == "request"]
            pending = [e for e in asked if e.get("id") not in closed]
            for e in pending:
                if e.get("run") == run and all(e.get(k) == what.get(k) for k in SAME):
                    return f"Already requested as {e['id']}; the user hasn't responded yet."
            if len(pending) >= MAX_PENDING:
                raise ToolError(f"{MAX_PENDING} requests are already waiting for the user")
            if self._today(asked) >= MAX_REQUESTS_PER_DAY:
                raise ToolError("too many requests in the last 24 hours")
            rid = "rq-" + secrets.token_hex(4)
            self._append("requests.jsonl", {
                "event": "request", "id": rid,
                "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                "run": run, **what, "reason": reason})
        if run is None:  # an interactive session: no run to block or resume
            return (f"Request {rid} was sent to the user, who decides in the workbench control "
                    "panel, not in this chat. Tell them you asked, continue with work that doesn't "
                    "need it, and use check_requests later.")
        return (f"Request {rid} was sent to the user, who hasn't responded yet. Continue with "
                "work that doesn't need it and use check_requests later. If nothing else is left, "
                "end your final message with BLOCKED; the run resumes when the user has "
                "responded to all your requests.")

    def _check(self, agent: dict[str, Any]) -> str:
        decisions = agent.get("decisions") or {}
        run = agent.get("run")
        with self._lock:
            entries = self._read("requests.jsonl")
            seen = {e.get("id") for e in entries if e.get("event") == "seen"}
            rows = []
            for e in entries:
                if e.get("event") != "request" or e.get("run") != run:
                    continue
                rid = e["id"]
                row = {k: e[k] for k in ("id", *SAME) if k in e}
                d = decisions.get(rid)
                row["state"] = d["state"] if d else "pending"
                if d:
                    row.update({k: d[k] for k in ("granted", "expires", "note", "answer")
                                if d.get(k)})
                    if d["state"] == "denied" and e.get("kind") == "question":
                        row["state"] = "dismissed without an answer"
                    if d["state"] == "approved" and e.get("kind") == "variable":
                        row["info"] = ("Use this value now. The variable itself is set when the "
                                       "run resumes.")
                    if d["state"] == "approved" and e.get("kind") == "secret":
                        row["info"] = ("Available when the run resumes. If you need it, end your "
                                       "final message with BLOCKED.")
                    if rid not in seen:
                        self._append("requests.jsonl", {"event": "seen", "id": rid,
                                     "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())})
                        seen.add(rid)
                rows.append(row)
        return json.dumps(rows, indent=1) if rows else "No requests in this run."

    @staticmethod
    def _credentials(agent: dict[str, Any]) -> str:
        attached = agent.get("attached") or {}
        rows = []
        for c in agent.get("credentials") or []:
            row = {k: c.get(k) for k in ("name", "description", "scope", "hosts", "delivery")}
            row["attached"] = c.get("name") in attached
            if row["attached"]:
                row["variable"] = attached[c["name"]]
            rows.append(row)
        if not rows:
            return ("No stored credentials. GitHub access is separate: it uses GH_TOKEN and "
                    "request_repo.")
        return json.dumps(rows, indent=1)

    def _ask(self, agent: dict[str, Any], args: dict[str, Any]) -> str:
        question = clean(args.get("question"), "question", MAX_REASON)
        options = args.get("options")
        if not isinstance(options, list) or not MIN_OPTIONS <= len(options) <= MAX_OPTIONS:
            raise ToolError(f"options must be a list of {MIN_OPTIONS} to {MAX_OPTIONS} answers")
        options = [" ".join(clean(o, "each option", MAX_OPTION).split()) for o in options]
        if len({o.lower() for o in options}) != len(options):
            raise ToolError("options must be different from each other")
        context = args.get("context")
        context = clean(context, "context", MAX_REASON) if context is not None else ""
        return self._request(agent, {"kind": "question", "question": question,
                                     "options": options}, context)

    @staticmethod
    def _check_repos(proposal: dict[str, Any], agent: dict[str, Any]) -> None:
        """Issues and grants only in the planner's own repos: the ones the user picked."""
        if "repos" not in agent:  # a policy from before this check
            return
        own = {r.lower() for r in agent.get("repos") or []}
        used = [(f"issue {i['key']}", i["repo"]) for i in proposal["issues"]]
        used += [(f"issue {i['key']} (replaces)", i["replaces"].split("#")[0])
                 for i in proposal["issues"] if i.get("replaces")]
        used += [("a workbench grant", g["repo"]) for g in proposal["workbench"]["grants"]]
        for what, repo in used:
            if repo.lower() not in own:
                names = ", ".join(sorted(agent.get("repos") or [])) or "none"
                raise ToolError(
                    f"{what} is in {repo}, which isn't one of the repositories this plan can use "
                    f"({names}); a coding workbench couldn't reach it. Put work there in "
                    "needs.outside, as a step for the user, and say so in questions if the plan "
                    "needs that repository.")

    def _proposal_issues(self, raw: Any) -> list[dict[str, Any]]:
        issues, keys, replaced = [], set(), set()
        for i, it in enumerate(_list(raw, "issues", MAX_ISSUES), 1):
            it = _obj(it, f"issues[{i}]", ("key", "title", "body", "repo", "priority",
                                          "dependsOn", "phase"), ("replaces",))
            key = clean(it["key"], "key", 40)
            if not KEY_RE.match(key):
                raise ToolError(f"issue key {key[:40]!r} must be letters, digits, . _ -")
            if key in keys:
                raise ToolError(f"issue key {key} is used twice")
            keys.add(key)
            repo = clean(it["repo"], "repo", 140)
            if not REPO_RE.match(repo):
                raise ToolError(f"issue {key}: repo must be OWNER/NAME")
            if it["priority"] not in ("P0", "P1", "P2"):
                raise ToolError(f"issue {key}: priority must be P0, P1 or P2")
            deps = [clean(d, "dependsOn entry", 140) for d in _list(it["dependsOn"], "dependsOn")]
            replaces = None
            if it.get("replaces") is not None:
                replaces = clean(it["replaces"], "replaces", 160)
                if not ISSUE_REF_RE.match(replaces):
                    raise ToolError(f"issue {key}: replaces must be an issue ref OWNER/NAME#N")
                if replaces.lower() in replaced:
                    raise ToolError(f"{replaces} is replaced by two issues")
                replaced.add(replaces.lower())
            issues.append({"key": key, "title": _line(it["title"], "title", MAX_SHORT),
                           "body": clean(it["body"], "body", MAX_TEXT), "repo": repo,
                           "priority": it["priority"],
                           "dependsOn": deps, "phase": _line(it["phase"], "phase", 60),
                           **({"replaces": replaces} if replaces else {})})
        # An existing issue (OWNER/NAME#N) can be named as a dependency.
        graph = {i["key"]: [d for d in i["dependsOn"] if not ISSUE_REF_RE.match(d)]
                 for i in issues}
        for k, deps in graph.items():
            for d in deps:
                if d not in graph:
                    raise ToolError(f"issue {k} depends on {d[:40]}, which isn't in the proposal")
                if d == k:
                    raise ToolError(f"issue {k} depends on itself")
            if len(set(deps)) != len(deps):
                raise ToolError(f"issue {k} lists a dependency twice")
        if cycle := find_cycle(graph):
            raise ToolError("dependsOn has a cycle: " + " -> ".join(cycle))
        return issues

    @staticmethod
    def _env_name(value: Any, agent: dict[str, Any], what: str) -> str:
        var = clean(value, what, 64)
        if not ENV_RE.match(var):
            raise ToolError(f"{what} {var[:40]!r} must be UPPER_SNAKE_CASE")
        rules = agent.get("reserved_env") or {}
        if var in rules.get("names", []) or var.startswith(tuple(rules.get("prefixes", []))) \
                or var.endswith(tuple(rules.get("suffixes", []))):
            raise ToolError(f"{var} is reserved and can't be used")
        return var

    def _proposal_workbench(self, raw: Any, agent: dict[str, Any]) -> dict[str, Any]:
        # No logOnly: an agent can't propose turning off the network limits.
        wb = _obj(raw, "workbench", optional=("grants", "hosts", "credentials", "variables"))
        out: dict[str, Any] = {"grants": [], "hosts": [], "credentials": []}
        for g in _list(wb.get("grants", []), "grants"):
            g = _obj(g, "a grant", ("repo",), SCOPES)
            repo = clean(g["repo"], "repo", 140)
            if not REPO_RE.match(repo):
                raise ToolError("grant repo must be OWNER/NAME")
            grant = {"repo": repo}
            for scope in SCOPES:
                grant[scope] = g.get(scope, "none")
                if grant[scope] not in ACCESS:
                    raise ToolError(f"{scope} must be none, read or write")
            out["grants"].append(grant)
        out["hosts"] = [check_domain(h) for h in _list(wb.get("hosts", []), "hosts")]
        stored = {c.get("name") for c in agent.get("credentials") or []}
        for c in _list(wb.get("credentials", []), "credentials"):
            c = _obj(c, "a credential", ("name", "envVar"))
            name = clean(c["name"], "name", 40)
            if name not in stored:
                raise ToolError(f"no stored credential named {name[:40]}; see list_credentials, "
                                "or describe a new one under needs.credentials")
            out["credentials"].append({"name": name,
                                       "envVar": self._env_name(c["envVar"], agent, "envVar")})
        if "variables" in wb:
            out["variables"] = []
            for v in _list(wb["variables"], "variables"):
                v = _obj(v, "a variable", ("name", "value"))
                out["variables"].append({
                    "name": self._env_name(v["name"], agent, "variable name"),
                    "value": _line(v["value"], "variable value", MAX_VALUE)})
        return out

    @staticmethod
    def _proposal_needs(raw: Any) -> dict[str, Any]:
        needs = _obj(raw, "needs", optional=("credentials", "hosts", "manual", "outside"))
        out: dict[str, Any] = {"credentials": [], "hosts": [], "manual": [], "outside": []}
        for c in _list(needs.get("credentials", []), "needs.credentials"):
            c = _obj(c, "a needed credential",
                     ("name", "description", "hosts", "scope", "delivery", "reason"))
            name = clean(c["name"], "name", 40)
            if not CRED_RE.match(name) or name == "github":
                raise ToolError("credential name must be lower-case letters, digits and dashes, "
                                "not 'github'")
            if c["delivery"] not in ("injected", "exposed"):
                raise ToolError("delivery must be injected or exposed")
            out["credentials"].append({
                "name": name, "description": clean(c["description"], "description", MAX_REASON),
                "hosts": [check_domain(h) for h in _list(c["hosts"], "hosts")],
                "scope": clean(c["scope"], "scope", MAX_SHORT), "delivery": c["delivery"],
                "reason": clean(c["reason"], "reason", MAX_REASON)})
        for h in _list(needs.get("hosts", []), "needs.hosts"):
            h = _obj(h, "a needed host", ("host", "reason"))
            out["hosts"].append({"host": check_domain(h["host"]),
                                 "reason": clean(h["reason"], "reason", MAX_REASON)})
        for kind in ("manual", "outside"):
            for m in _list(needs.get(kind, []), f"needs.{kind}"):
                m = _obj(m, f"a {kind} need", ("text", "reason"))
                out[kind].append({"text": clean(m["text"], "text", MAX_REASON),
                                  "reason": clean(m["reason"], "reason", MAX_REASON)})
        return out

    def _propose(self, agent: dict[str, Any], args: dict[str, Any]) -> str:
        proposal: dict[str, Any] = {
            "title": _line(args.get("title"), "title", MAX_SHORT),
            "summary": clean(args.get("summary"), "summary", MAX_TEXT),
            "issues": self._proposal_issues(args.get("issues")),
            "workbench": self._proposal_workbench(args.get("workbench") or {}, agent),
            "needs": self._proposal_needs(args.get("needs") or {}),
            "risks": [clean(r, "risk", MAX_REASON)
                      for r in _list(args.get("risks", []), "risks")],
            "questions": [clean(q, "question", MAX_REASON)
                          for q in _list(args.get("questions", []), "questions")],
        }
        self._check_repos(proposal, agent)
        reject_secrets(proposal)
        if len(json.dumps(proposal, separators=(",", ":"))) > MAX_PROPOSAL:
            raise ToolError(f"the proposal is larger than {MAX_PROPOSAL // 1024} KB")
        run = agent.get("run")
        with self._lock:
            entries = [e for e in self._read("proposals.jsonl") if e.get("event") == "proposal"]
            if self._today(entries) >= MAX_PROPOSALS_PER_DAY:
                raise ToolError("too many proposals in the last 24 hours")
            revision = 1 + max((int(e.get("revision") or 0) for e in entries
                                if e.get("run") == run), default=0)
            if revision > MAX_REVISIONS:
                raise ToolError(f"this proposal has reached the limit of {MAX_REVISIONS} "
                                "revisions; end your run with BLOCKED and say what is open")
            pid = "pp-" + secrets.token_hex(4)
            self._append("proposals.jsonl", {
                "event": "proposal", "id": pid, "run": run, "revision": revision,
                "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                "proposal": proposal})
        return (f"Proposal {pid} (revision {revision}) was recorded for the user. It is only a "
                "proposal: nothing in it is granted until the user accepts it. Calling "
                "propose_plan again replaces it.")

    def _submit(self, agent: dict[str, Any], args: dict[str, Any]) -> str:
        result = args.get("result")
        if not isinstance(result, dict):
            raise ToolError("result must be an object")
        reject_secrets(result, RESULT_SECRET)
        if len(json.dumps(result, separators=(",", ":"))) > MAX_RESULT:
            raise ToolError(f"the result is larger than {MAX_RESULT // 1024} KB")
        run = agent.get("run")
        with self._lock:
            entries = [e for e in self._read("results.jsonl") if e.get("event") == "result"]
            if self._today(entries) >= MAX_RESULTS_PER_DAY:
                raise ToolError("too many results in the last 24 hours")
            rid = "jr-" + secrets.token_hex(4)
            self._append("results.jsonl", {
                "event": "result", "id": rid, "run": run,
                "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "result": result})
        return (f"Result {rid} was recorded. Calling submit_result again replaces it. "
                f"End with SUBMITTED: {rid}.")

    def call(self, name: str, args: dict[str, Any], agent: dict[str, Any], allowed: Any) -> str:
        tool = next((t for t in TOOLS if t["name"] == name), None)
        if tool is None:
            raise ToolError(f"unknown tool {name}")
        extra = set(args) - set(tool["inputSchema"]["properties"])
        if extra:
            raise ToolError(f"unknown argument {sorted(extra)[0][:40]}")
        if name == "check_requests":
            return self._check(agent)
        if name == "list_credentials":
            return self._credentials(agent)
        if name == "report_status":
            state = args.get("state")
            if state not in STATES:
                raise ToolError(f"state must be one of {', '.join(STATES)}")
            summary = clean(args.get("summary"), "summary", MAX_SHORT)
            with self._lock:
                if self._today(self._read("status.jsonl")) >= MAX_STATUS_PER_DAY:
                    raise ToolError("too many status reports in the last 24 hours")
                self._append("status.jsonl", {
                    "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                    "run": agent.get("run"), "state": state, "summary": summary})
            return "Recorded."
        if name == "propose_plan":
            return self._propose(agent, args)
        if name == "submit_result":
            return self._submit(agent, args)
        if name == "ask_user":
            return self._ask(agent, args)
        reason = clean(args.get("reason"), "reason", MAX_REASON)
        if name == "request_egress":
            domain = check_domain(args.get("domain"))
            if not domain.startswith("*.") and allowed(domain):
                return f"{domain} is already allowed."
            return self._request(agent, {"kind": "egress", "domain": domain}, reason)
        if name == "request_secret":
            cred = clean(args.get("name"), "name", 40)
            if not CRED_RE.match(cred) or cred == "github":
                raise ToolError("name must be lower-case letters, digits and dashes, not 'github'")
            scope = clean(args.get("scope"), "scope", MAX_SHORT)
            attached = agent.get("attached") or {}
            if cred in attached:
                return (f"{cred} is already attached as {attached[cred]}. If that variable isn't "
                        "set, it arrives with the run's next round.")
            text = self._request(agent, {"kind": "secret", "name": cred, "scope": scope}, reason)
            if not any(c.get("name") == cred for c in agent.get("credentials") or []):
                text += (f" No credential named {cred} is stored, so the user has to create it "
                         "first. If one in list_credentials fits, request that one instead.")
            return text
        if name == "request_variable":
            var = clean(args.get("name"), "name", 64)
            if not ENV_RE.match(var):
                raise ToolError("name must be UPPER_SNAKE_CASE")
            rules = agent.get("reserved_env") or {}
            if var in rules.get("names", []) or var.startswith(tuple(rules.get("prefixes", []))) \
                    or var.endswith(tuple(rules.get("suffixes", []))):
                raise ToolError(f"{var} is reserved and can't be requested")
            if var in (agent.get("variables") or []) \
                    or var in (agent.get("attached") or {}).values():
                return (f"{var} is already set. If it isn't in your environment, it arrives with "
                        "the run's next round. If you need another value, use ask_user.")
            what = {"kind": "variable", "name": var}
            if args.get("suggested_value") is not None:
                value = clean(args["suggested_value"], "suggested_value", MAX_VALUE)
                if "\n" in value:
                    raise ToolError("suggested_value must be one line")
                what["suggested"] = value
            return self._request(agent, what, reason)
        if name == "request_preview":
            port = args.get("port")
            if type(port) is not int or not 1024 <= port <= 65535:
                raise ToolError("port must be a number from 1024 to 65535")
            now = agent.get("preview") or {}
            if now.get("port") == port:
                return (f"Port {port} is already shown at {now.get('url')}. Tell the user that "
                        "URL; it works while your server runs.")
            text = self._request(agent, {"kind": "preview", "port": port}, reason)
            if now:
                text += f" Port {now.get('port')} is shown now."
            return text
        repo = clean(args.get("repo"), "repo", 140)
        if not REPO_RE.match(repo):
            raise ToolError("repo must be OWNER/NAME")
        if args.get("permission") not in ("read", "write"):
            raise ToolError("permission must be read or write")
        return self._request(agent, {"kind": "repo", "repo": repo,
                                     "permission": args["permission"]}, reason)

    # MCP over HTTP -------------------------------------------------------------

    def handle(self, method: str, path: str, body: bytes | None, agent: dict[str, Any],
               allowed: Any) -> tuple[int, dict[str, Any] | None]:
        """Answer one HTTP request: (status, JSON body or None)."""
        if path.split("?", 1)[0] != MCP_PATH:
            return 404, {"error": "not found"}
        if method != "POST":
            return 405, None  # no server-sent stream and no sessions
        if body is None or len(body) > MAX_BODY:
            return 413, {"error": "request too large"}
        try:
            msg = json.loads(body)
        except (ValueError, RecursionError):
            return 400, rpc_error(None, -32700, "parse error")
        if not isinstance(msg, dict) or not isinstance(msg.get("method"), str):
            # Batches aren't part of current MCP; replies to us are ignored.
            if isinstance(msg, dict) and ("result" in msg or "error" in msg):
                return 202, None
            return 400, rpc_error(None, -32600, "invalid request")
        if "id" not in msg:
            return 202, None  # notification
        rid, params = msg["id"], msg.get("params")
        params = params if isinstance(params, dict) else {}
        if msg["method"] == "initialize":
            want = params.get("protocolVersion")
            return 200, rpc_result(rid, {
                "protocolVersion": want if want in PROTOCOLS else PROTOCOLS[1],
                "capabilities": {"tools": {}},
                "serverInfo": {"name": "workbench", "version": "1"}})
        if msg["method"] == "ping":
            return 200, rpc_result(rid, {})
        if msg["method"] == "tools/list":
            return 200, rpc_result(rid, {"tools": TOOLS})
        if msg["method"] == "tools/call":
            args = params.get("arguments")
            try:
                text, failed = self.call(str(params.get("name")),
                                         args if isinstance(args, dict) else {},
                                         agent, allowed), False
            except ToolError as e:
                text, failed = str(e), True
            except OSError as e:
                log.error(f"request log: {e}")
                text, failed = "the request could not be recorded", True
            return 200, rpc_result(rid, {"content": [{"type": "text", "text": text}],
                                         "isError": failed})
        return 200, rpc_error(rid, -32601, "method not found")


def rpc_result(rid: Any, result: dict[str, Any]) -> dict[str, Any]:
    return {"jsonrpc": "2.0", "id": rid, "result": result}


def rpc_error(rid: Any, code: int, message: str) -> dict[str, Any]:
    return {"jsonrpc": "2.0", "id": rid, "error": {"code": code, "message": message}}
