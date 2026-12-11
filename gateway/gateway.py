"""Workbench egress gateway: a mitmproxy addon.

Policy (reloaded when it changes): ``/run/gateway/policy.json``, a tmpfs file
that ``wb`` writes through ``podman exec``. Until that exists (for example right
after a restart), the host's copy at ``/etc/gateway/policy.json`` is used. Host
bind mounts are not watched directly because the Podman machine's virtiofs
cache can serve stale content to a long-running process for several seconds.

- Default deny. CONNECT and plain-HTTP requests go through only to allowed
  hosts and ports. Everything else gets a 403 from the gateway.
- TLS to allowed hosts is passed through untouched, unless the host is bound
  to a secret. Only bound hosts are decrypted.
- On bound hosts, a credential's placeholder in its header (Authorization by
  default) is replaced with the real value. A workbench can have several
  named credentials; each is bound to its own hosts.
- A credential marked ``model_api`` (headless runs' Claude token) is the only
  way to authenticate on its hosts, apart from other credentials bound there.
  Otherwise an agent could send data to someone else's account with their key.
  Its event streams are passed on as they arrive, and still scrubbed.
- GitHub credentials are limited to the workbench's repositories. A GitHub
  App source can hold several permission groups (one installation token per
  distinct permission set); the token is picked by the repository a request
  targets: REST and git paths, and for GraphQL the owner/name variables,
  literal ``repository(...)`` calls, or node IDs resolved through the API.
- On GitHub hosts, writes must be on the allowlist in github_guard.py. It is
  built in, so no policy or mode turns it off.
- Requests to GitHub are also checked for credentials (leak_check.py).
- Values listed in decoys.json lock the workbench at once (decoys.py).
- Kill switch: repeated blocked attempts lock the workbench. The gateway then
  refuses everything, and restarts to cut open connections. The lock is a file
  that only ``wb unlock`` removes, so it survives restarts.
- Temporary access ends here, not only in the control plane: a policy with
  ``until`` carries the policy that replaces it then (``after``).
- ``http://workbench.internal/mcp`` is answered by the gateway itself: agents
  ask for access there (see agent_api.py).
- Every decision is appended to ``/logs/egress.jsonl``.
- The autonomous lab's gateway is the same addon, started with WB_LAB_ORG.
  Then lab_guard.py replaces github_guard.py (a denylist that keeps the lab
  private and inside its org), and there's no request API, because nobody
  approves anything in the lab. With WB_USAGE_CEILING, model requests are
  refused while the subscription is used past the lab's share
  (usage_ceiling.py). Both are set when the container starts, never by policy;
  WB_USAGE_FILE lets labd change the limits later.

The workbench never sees real credentials. Secret sources are files mounted
into this container (Podman secrets) or GitHub App installation tokens minted
here from the App's private key.
"""

from __future__ import annotations

import asyncio
import base64
import fnmatch
import ipaddress
import json
import logging
import os
import re
import threading
import time
import urllib.request
from collections import deque
from dataclasses import dataclass, field
from typing import Any

from mitmproxy import ctx, http, tls

import decoys
import github_guard
import lab_guard
import leak_check
from usage_ceiling import Night, UsageCeiling, parse_limits, parse_usage_file
from agent_api import AGENT_HOST, AgentApi

log = logging.getLogger(__name__)

DEFAULT_POLICY = "/run/gateway/policy.json"  # pushed live by wb (tmpfs)
SEED_POLICY = "/etc/gateway/policy.json"  # host copy, used until a push
DEFAULT_LOG = "/logs/egress.jsonl"
GITHUB_API = "https://api.github.com"

# The kill switch: this many of one kind within the window locks the workbench.
# Blocked hosts don't count, because package installs can hit many by accident.
LOCK_FILE = "lockdown.json"  # next to the egress log; its existence is the lock
STRIKE_WINDOW = 3600.0
STRIKE_LIMITS = {
    "leak": (3, "requests that seemed to contain a credential"),
    "refused": (20, "refused GitHub requests"),
}
LOCKED = ("this workbench is locked because of repeated blocked attempts. "
          "Stop here: only the user can unlock it")


# --------------------------------------------------------------------------
# Host matching


def norm_host(host: str) -> str:
    return host.strip().rstrip(".").lower()


def host_matches(host: str, pattern: str) -> bool:
    """Exact host, or ``*.example.com`` for strict subdomains of it."""
    host, pattern = norm_host(host), norm_host(pattern)
    if pattern.startswith("*."):
        suffix = pattern[1:]  # ".example.com"
        return host.endswith(suffix) and len(host) > len(suffix)
    return host == pattern


def is_ip(host: str) -> bool:
    try:
        ipaddress.ip_address(host.strip("[]"))
        return True
    except ValueError:
        return False


# --------------------------------------------------------------------------
# Secrets


class SecretError(Exception):
    pass


class FileSource:
    """A static credential read from a mounted file (for example a PAT)."""

    def __init__(self, path: str):
        self.path = path
        self._value: str | None = None
        self._mtime = 0.0

    def get(self, repo: str | None = None) -> str:  # noqa: ARG002 - one value for all repos
        try:
            mtime = os.stat(self.path).st_mtime
            if self._value is None or mtime != self._mtime:
                with open(self.path, encoding="utf-8") as f:
                    self._value = f.read().strip()
                self._mtime = mtime
        except OSError as e:
            raise SecretError(f"cannot read secret file: {e}") from e
        if not self._value:
            raise SecretError("secret file is empty")
        return self._value


def b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def github_app_jwt(app_id: str, key_pem: bytes, now: float | None = None) -> str:
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import padding

    now = int(now if now is not None else time.time())
    header = b64url(json.dumps({"alg": "RS256", "typ": "JWT"}).encode())
    payload = b64url(
        json.dumps({"iat": now - 60, "exp": now + 540, "iss": str(app_id)}).encode()
    )
    signing_input = f"{header}.{payload}".encode()
    key = serialization.load_pem_private_key(key_pem, password=None)
    sig = key.sign(signing_input, padding.PKCS1v15(), hashes.SHA256())  # type: ignore[union-attr]
    return f"{header}.{payload}.{b64url(sig)}"


class GitHubAppSource:
    """Short-lived installation tokens, one per permission group.

    Each group is ``{"repositories": [names], "permissions": {...}}``. A
    request is served with the token of the group that holds its repository;
    requests that name no repository get the first group's token. A group
    with no repositories is installation-wide and covers any repository not
    named by another group.
    """

    def __init__(
        self,
        app_id: str,
        installation_id: str,
        key_path: str,
        groups: list[dict[str, Any]],
        api: str = GITHUB_API,
    ):
        if not groups:
            raise ValueError("github_app source needs at least one group")
        self.app_id = str(app_id)
        self.installation_id = str(installation_id)
        self.key_path = key_path
        self.groups = [{"repositories": [r.lower() for r in g.get("repositories", [])],
                        "permissions": dict(g.get("permissions", {}))} for g in groups]
        self.api = api
        self._tokens: dict[int, tuple[str, float]] = {}
        self._lock = threading.Lock()

    # Kept for callers and tests that think in a single group.
    @property
    def repositories(self) -> list[str]:
        return [r for g in self.groups for r in g["repositories"]]

    def group_of(self, repo: str | None) -> int | None:
        """Index of the group holding ``owner/name`` (or bare name)."""
        if repo is None:
            return 0
        name = repo.lower().split("/", 1)[-1]
        for i, g in enumerate(self.groups):
            if name in g["repositories"]:
                return i
        # A group naming no repositories gets an installation-wide token
        # (the lab's), so it covers repositories created after start-up.
        for i, g in enumerate(self.groups):
            if not g["repositories"]:
                return i
        return None

    def get(self, repo: str | None = None) -> str:
        i = self.group_of(repo)
        if i is None:
            raise SecretError(f"no permission group covers {repo}")
        return self.token(i)

    def token(self, i: int) -> str:
        with self._lock:
            cached = self._tokens.get(i)
            if cached and time.time() < cached[1] - 300:
                return cached[0]
            tok = self._mint(self.groups[i])
            self._tokens[i] = tok
            log.info("minted GitHub installation token for %s", self.groups[i]["repositories"])
            return tok[0]

    def all_tokens(self) -> list[str]:
        return [self.token(i) for i in range(len(self.groups))]

    def _mint(self, group: dict[str, Any]) -> tuple[str, float]:
        try:
            with open(self.key_path, "rb") as f:
                key = f.read()
        except OSError as e:
            raise SecretError(f"cannot read GitHub App key: {e}") from e
        body: dict[str, Any] = {"permissions": group["permissions"]}
        if group["repositories"]:
            body["repositories"] = group["repositories"]
        req = urllib.request.Request(
            f"{self.api}/app/installations/{self.installation_id}/access_tokens",
            data=json.dumps(body).encode(),
            method="POST",
            headers={
                "Accept": "application/vnd.github+json",
                "Authorization": f"Bearer {github_app_jwt(self.app_id, key)}",
                "X-GitHub-Api-Version": "2022-11-28",
                "User-Agent": "boopernet-workbench-gateway",
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=20) as resp:
                data = json.load(resp)
        except Exception as e:  # noqa: BLE001 - surface any failure as SecretError
            raise SecretError(f"GitHub token mint failed: {e}") from e
        expires = time.time() + 3000  # tokens last 1 h; refresh well before
        return data["token"], expires


NODE_QUERY = (
    "query($id: ID!) { node(id: $id) { __typename "
    "... on Repository { nameWithOwner } "
    "... on PullRequest { repository { nameWithOwner } } "
    "... on Issue { repository { nameWithOwner } } "
    "... on IssueComment { repository { nameWithOwner } } "
    "... on PullRequestReview { repository { nameWithOwner } } "
    "... on PullRequestReviewComment { repository { nameWithOwner } } "
    "... on PullRequestReviewThread { repository { nameWithOwner } } "
    "... on Commit { repository { nameWithOwner } } "
    "... on Ref { repository { nameWithOwner } } } }"
)


def graphql_node_repo(token: str, node_id: str, api: str = GITHUB_API) -> str | None:
    """owner/name of the repository a node belongs to, if this token can see it."""
    req = urllib.request.Request(
        f"{api}/graphql",
        data=json.dumps({"query": NODE_QUERY, "variables": {"id": node_id}}).encode(),
        method="POST",
        headers={"Authorization": f"bearer {token}", "User-Agent": "boopernet-workbench-gateway",
                 "Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            data = json.load(resp)
    except Exception:  # noqa: BLE001 - unresolvable is handled by the caller
        return None
    node = (data.get("data") or {}).get("node") or {}
    name = node.get("nameWithOwner") or (node.get("repository") or {}).get("nameWithOwner")
    return name.lower() if isinstance(name, str) else None


@dataclass
class Secret:
    name: str
    placeholder: str
    hosts: list[str]
    source: Any
    repos: list[str] = field(default_factory=list)  # "owner/name", lower-case
    deny: list[dict[str, str]] = field(default_factory=list)
    header: str = "authorization"  # where the placeholder is swapped
    model_api: bool = False  # see the module docstring

    def bound_to(self, host: str) -> bool:
        return any(host_matches(host, h) for h in self.hosts)


def make_source(spec: dict[str, Any]) -> Any:
    kind = spec.get("type")
    if kind == "file":
        return FileSource(spec["path"])
    if kind == "github_app":
        groups = spec.get("groups")
        if groups is None:  # policy v1: one group
            groups = [{"repositories": list(spec.get("repositories", [])),
                       "permissions": dict(spec.get("permissions", {}))}]
        return GitHubAppSource(
            app_id=spec["app_id"],
            installation_id=spec["installation_id"],
            key_path=spec["key_path"],
            groups=groups,
        )
    raise ValueError(f"unknown secret source type: {kind!r}")


# --------------------------------------------------------------------------
# Policy


@dataclass
class Policy:
    workbench: str = "unknown"
    mode: str = "enforce"  # or "log": allow everything, still log
    allow: list[str] = field(default_factory=list)
    connect_ports: list[int] = field(default_factory=lambda: [443])
    http_ports: list[int] = field(default_factory=lambda: [80])
    secrets: list[Secret] = field(default_factory=list)
    # For the request API: {"run": id, "decisions": {id: {...}}, "closed": [ids],
    # "credentials": [metadata], "reserved_env": {...}, "attached": {name: variable},
    # "variables": [names]}
    agent: dict[str, Any] = field(default_factory=dict)

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> "Policy":
        secrets = [
            Secret(
                name=s["name"],
                placeholder=s["placeholder"],
                hosts=[norm_host(h) for h in s["hosts"]],
                source=make_source(s["source"]),
                repos=[r.lower() for r in s.get("repos", [])],
                deny=list(s.get("deny", [])),
                header=str(s.get("header") or "authorization").lower(),
                model_api=s.get("model_api") is True,
            )
            for s in d.get("secrets", [])
        ]
        for s in secrets:
            if len(s.placeholder) < 12:
                raise ValueError(f"placeholder for {s.name} is too short")
            if not re.fullmatch(r"[a-z0-9-]+", s.header) or s.header in ("host", "cookie"):
                raise ValueError(f"header for {s.name} is not allowed: {s.header!r}")
        placeholders = [s.placeholder for s in secrets]
        if len(set(placeholders)) != len(placeholders):
            raise ValueError("placeholders must be unique")
        mode = d.get("mode", "enforce")
        if mode not in ("enforce", "log"):
            raise ValueError(f"unknown mode {mode!r}")
        return cls(
            workbench=d.get("workbench", "unknown"),
            mode=mode,
            allow=[norm_host(h) for h in d.get("allow", [])],
            connect_ports=[int(p) for p in d.get("connect_ports", [443])],
            http_ports=[int(p) for p in d.get("http_ports", [80])],
            secrets=secrets,
            agent={**(d.get("agent") or {}), "attached": dict(d.get("attached") or {}),
                   "variables": list(d.get("variables") or [])},
        )

    def secret_for(self, host: str) -> Secret | None:
        for s in self.secrets:
            if s.bound_to(host):
                return s
        return None

    def secrets_for(self, host: str) -> list[Secret]:
        return [s for s in self.secrets if s.bound_to(host)]

    def host_allowed(self, host: str) -> bool:
        if self.mode == "log":
            return True
        if self.secret_for(host):
            return True
        if is_ip(host):
            return host in self.allow
        return any(host_matches(host, p) for p in self.allow)


def current_policy(doc: dict[str, Any], now: float | None = None) -> dict[str, Any]:
    """The policy in force now: follows ``after`` past each expired ``until``."""
    now = time.time() if now is None else now
    while doc.get("until") is not None and now >= float(doc["until"]):
        doc = {"agent": doc.get("agent"), **doc["after"]}
    return doc


GITHUB_GIT_PATH = re.compile(
    r"^/([^/]+)/([^/]+?)(?:\.git)?/(?:info/refs|git-upload-pack|git-receive-pack|info/lfs)"
)
GITHUB_REST_PATH = re.compile(r"^/repos/([^/]+)/([^/?#]+)")


def github_repo_of(host: str, path: str) -> str | None:
    """owner/name targeted by a GitHub REST or git request, if any."""
    host = norm_host(host)
    path = path.split("?", 1)[0]
    if host == "github.com":
        m = GITHUB_GIT_PATH.match(path)
    elif host in ("api.github.com", "uploads.github.com"):
        m = GITHUB_REST_PATH.match(path)
    else:
        m = None
    if not m:
        return None
    return f"{m.group(1)}/{m.group(2)}".lower()


GQL_REPO_LITERAL = re.compile(
    r'repository\s*\(\s*(?:owner\s*:\s*"([^"]+)"\s*,\s*name\s*:\s*"([^"]+)"|'
    r'name\s*:\s*"([^"]+)"\s*,\s*owner\s*:\s*"([^"]+)")')
# Current GitHub node IDs: an upper-case type prefix, "_", then base64url
# starting with "k" (msgpack), e.g. PR_kwDOAbc123, R_kgDOXyz.
NODE_ID = re.compile(r"^[A-Z]{1,6}_k[A-Za-z0-9_-]{8,}$")
NODE_ID_LITERAL = re.compile(r'"([A-Z]{1,6}_k[A-Za-z0-9_-]{8,})"')


def graphql_targets(body: bytes | None) -> tuple[set[str], set[str]]:
    """Repositories named in a GraphQL request, and node IDs to resolve.

    Repositories come from ``owner`` + ``name``/``repo`` variables and from
    literal ``repository(owner: "..", name: "..")`` calls; node IDs are any
    ID-shaped strings in the variables or the query text.
    """
    repos: set[str] = set()
    nodes: set[str] = set()
    if not body:
        return repos, nodes
    try:
        doc = json.loads(body[:BODY_SCAN_LIMIT * 4])
    except (ValueError, UnicodeDecodeError):
        return repos, nodes
    docs = doc if isinstance(doc, list) else [doc]
    for d in docs:
        if not isinstance(d, dict):
            continue
        query = d.get("query") if isinstance(d.get("query"), str) else ""
        for m in GQL_REPO_LITERAL.finditer(query):
            owner, name = (m.group(1), m.group(2)) if m.group(1) else (m.group(4), m.group(3))
            repos.add(f"{owner}/{name}".lower())
        nodes.update(NODE_ID_LITERAL.findall(query))
        variables = d.get("variables")

        def walk(v: Any) -> None:
            if isinstance(v, dict):
                owner = v.get("owner")
                name = v.get("name", v.get("repo"))
                if isinstance(owner, str) and isinstance(name, str) and "/" not in name:
                    repos.add(f"{owner}/{name}".lower())
                for x in v.values():
                    walk(x)
            elif isinstance(v, list):
                for x in v:
                    walk(x)
            elif isinstance(v, str) and NODE_ID.match(v):
                nodes.add(v)

        walk(variables)
    return repos, nodes


BODY_SCAN_LIMIT = 64 * 1024


def rule_denies(rule: dict[str, str], method: str, path: str,
                body: bytes | None) -> bool:
    """A rule matches when all of its fields match.

    ``method`` and ``path`` are regexes matched against the whole value (path
    without the query string). ``body`` is a regex searched in the first
    64 KiB of the request body; if the body was streamed and can't be read,
    a body rule matches (fail closed).
    """
    if not any(k in rule for k in ("method", "path", "body")):
        return False
    if "method" in rule and not re.fullmatch(rule["method"], method, re.IGNORECASE):
        return False
    if "path" in rule and not re.fullmatch(rule["path"], path.split("?", 1)[0]):
        return False
    if "body" in rule:
        if body is None:
            return True
        text = body[:BODY_SCAN_LIMIT].decode("latin-1")
        if not re.search(rule["body"], text):
            return False
    return True


def replace_placeholder(value: str, placeholder: str, real: str) -> str | None:
    """Swap the placeholder inside an Authorization value; None if absent.

    Handles ``token X`` / ``Bearer X`` and ``Basic base64(user:X)``.
    """
    if placeholder in value:
        return value.replace(placeholder, real)
    scheme, _, rest = value.partition(" ")
    if scheme.lower() == "basic" and rest:
        try:
            decoded = base64.b64decode(rest.strip(), validate=True).decode()
        except (ValueError, UnicodeDecodeError):
            return None
        if placeholder in decoded:
            swapped = decoded.replace(placeholder, real)
            return f"{scheme} {base64.b64encode(swapped.encode()).decode()}"
    return None


def contains_placeholder(value: str, placeholder: str) -> bool:
    return replace_placeholder(value, placeholder, "x") is not None


def stream_scrubber(real: str, placeholder: str) -> Any:
    """Replace ``real`` in a streamed body, also when it's split across chunks.

    Only holds back bytes that could be the start of ``real``, so events aren't
    delayed. mitmproxy calls it with b"" at the end.
    """
    secret, safe = real.encode(), placeholder.encode()
    held = b""

    def scrub(chunk: bytes) -> list[bytes]:
        nonlocal held
        data = (held + chunk).replace(secret, safe)
        keep = 0
        if chunk:
            keep = next((n for n in range(min(len(secret) - 1, len(data)), 0, -1)
                         if data.endswith(secret[:n])), 0)
        out, held = data[:len(data) - keep], data[len(data) - keep:]
        return [out] if out else []  # an empty chunk could end the response

    return scrub


# --------------------------------------------------------------------------
# Addon


def deny(flow: http.HTTPFlow, status: int, reason: str) -> None:
    if flow.metadata.get("lab"):
        # Nobody approves anything in the lab, so there's no one to ask.
        msg = (f"lab gateway: {reason}\n"
               "This is one of the lab's walls. Don't work around it: repeated "
               "attempts lock the whole lab.\n")
    else:
        msg = (
            f"workbench gateway: {reason}\n"
            "Ask the user for access (for a host: the request_egress tool) instead of "
            "working around this block.\n"
        )
    flow.response = http.Response.make(
        status, msg.encode(), {"Content-Type": "text/plain; charset=utf-8",
                               "X-Workbench-Gateway": "denied"}
    )


class Gateway:
    def __init__(self) -> None:
        self.policy = Policy()
        self.policy_path = DEFAULT_POLICY
        self.seed_path = SEED_POLICY
        self.log_path = DEFAULT_LOG
        self._policy_raw: bytes | None = None
        self._policy_doc: dict[str, Any] = {}  # the last good one, for its expiry
        self._policy_checked = 0.0
        self.agent_api = AgentApi(os.path.dirname(DEFAULT_LOG))
        self._log_lock = threading.Lock()
        self.locked = False
        self._strikes: dict[str, deque[float]] = {k: deque() for k in STRIKE_LIMITS}
        self.decoys_path = decoys.DEFAULT_PATH
        self._decoys_raw: bytes | None = None
        self.decoys: tuple[bytes, ...] = ()
        self.exit = os._exit  # replaced in tests
        self._node_repo: dict[str, str | None] = {}
        self.resolve_node = graphql_node_repo  # replaced in tests
        # The lab (see the module docstring). A bad value stops the gateway
        # from starting, so it can't fall back to running without them.
        self.lab_org = os.environ.get("WB_LAB_ORG", "").strip() or None
        if self.lab_org is not None and not re.fullmatch(r"[A-Za-z0-9-]+", self.lab_org):
            raise ValueError(f"bad WB_LAB_ORG {self.lab_org!r}")
        ceiling = os.environ.get("WB_USAGE_CEILING", "").strip()
        night = os.environ.get("WB_USAGE_NIGHT", "").strip()
        self.ceiling = UsageCeiling(parse_limits(ceiling), night=Night(night) if night else None) \
            if ceiling else None
        self.usage_file = os.environ.get("WB_USAGE_FILE", "").strip() or None
        self._usage_raw: bytes | None = None
        self._usage_logged = 0.0

    # options -------------------------------------------------------------

    def load(self, loader: Any) -> None:
        loader.add_option("gateway_policy", str, DEFAULT_POLICY, "Live policy JSON path")
        loader.add_option("gateway_policy_seed", str, SEED_POLICY,
                          "Policy used while the live path does not exist")
        loader.add_option("gateway_log", str, DEFAULT_LOG, "Egress log path (JSONL)")
        loader.add_option("gateway_decoys", str, decoys.DEFAULT_PATH, "Decoy credentials (JSON)")

    def configure(self, updated: set[str]) -> None:
        if "gateway_log" in updated:
            self.log_path = ctx.options.gateway_log
            self.agent_api.log_dir = os.path.dirname(self.log_path)
            self.locked = self.locked or os.path.lexists(self._lock_path())
            if self.locked:
                # Not an error: mitmdump exits if one is logged during startup.
                log.warning("this workbench is locked; everything is refused")
        if "gateway_decoys" in updated:
            self.decoys_path = ctx.options.gateway_decoys
            self._decoys_raw = None
            self.reload_decoys()
        if "gateway_policy_seed" in updated:
            self.seed_path = ctx.options.gateway_policy_seed
        if "gateway_policy" in updated or "gateway_policy_seed" in updated:
            self.policy_path = ctx.options.gateway_policy
            self._policy_raw = None
            self.reload(force=True)

    # policy --------------------------------------------------------------

    def reload(self, force: bool = False) -> None:
        """Re-read the policy at most once a second; apply it if it changed.

        Changes are detected by content (mtime is only second-resolution on
        the host bind mount). If the file is briefly unreadable, for example
        while the host renames a new version into place, or invalid, the last
        good policy stays in force. Before the first good load, everything is
        denied.
        """
        now = time.monotonic()
        if not force and now - self._policy_checked < 1.0:
            return
        self._policy_checked = now
        self.reload_decoys()
        self.reload_usage()
        raw = self._policy_raw
        try:
            try:
                with open(self.policy_path, "rb") as f:
                    raw = f.read()
            except FileNotFoundError:
                with open(self.seed_path, "rb") as f:
                    raw = f.read()
        except OSError as e:
            log.warning(f"policy unreadable, keeping the current one: {e}")
        if raw is not None and raw != self._policy_raw:
            self._policy_raw = raw
            try:
                self._use(json.loads(raw))
                return
            except (ValueError, KeyError, TypeError, AttributeError) as e:
                log.error(f"invalid policy, keeping the current one: {e}")
        # Expiry applies to the policy in force, even if a newer one is bad.
        until = self._policy_doc.get("until")
        if until is not None and time.time() >= float(until):
            try:
                self._use(self._policy_doc)
            except (ValueError, KeyError, TypeError, AttributeError) as e:
                log.error(f"policy expired and its successor is invalid, denying all: {e}")
                self.policy, self._policy_doc = Policy(), {}

    def reload_usage(self) -> None:
        """Apply new usage limits from WB_USAGE_FILE. Missing or broken: the
        current ones stay. Only with a ceiling: the file can't turn one on."""
        if not self.ceiling or not self.usage_file:
            return
        try:
            with open(self.usage_file, "rb") as f:
                raw = f.read()
        except FileNotFoundError:
            return
        except OSError as e:
            log.warning(f"usage limits unreadable, keeping the current ones: {e}")
            return
        if raw == self._usage_raw:
            return
        self._usage_raw = raw
        try:
            limits, night = parse_usage_file(raw)
        except (ValueError, TypeError, KeyError) as e:
            log.error(f"invalid usage limits, keeping the current ones: {e}")
            return
        self.ceiling.set_limits(limits, night)
        self.record({"event": "usage_limits", "limits": limits,
                     "night": night and {"limits": night.limits}})

    def reload_decoys(self) -> None:
        """Apply a new decoys file. Missing or broken: the last good one stays."""
        try:
            with open(self.decoys_path, "rb") as f:
                raw = f.read()
        except FileNotFoundError:
            return
        except OSError as e:
            log.warning(f"decoys unreadable, keeping the current ones: {e}")
            return
        if raw == self._decoys_raw:
            return
        self._decoys_raw = raw
        try:
            self.decoys = decoys.parse(raw)
        except (ValueError, TypeError) as e:
            log.error(f"invalid decoys file, keeping the current ones: {e}")
            return
        self.record({"event": "decoys_loaded", "count": len(self.decoys)})

    def decoy_seen(self, flow: http.HTTPFlow, entry: dict[str, Any], host: str) -> None:
        """A decoy credential was sent: refuse, and lock the workbench at once."""
        # The request's text isn't logged: it may hold the decoy.
        self.record({**entry, "path": "(hidden)", "action": "deny", "why": "decoy"})
        deny(flow, 403, LOCKED)
        if not self.locked:
            self.lock_down(f"a decoy credential was sent to {host}. Something in the "
                           "workbench went looking for secrets")

    def _use(self, doc: dict[str, Any]) -> None:
        doc = current_policy(doc)
        new = Policy.from_dict(doc)
        if doc.get("until") is not None:
            float(doc["until"])
            Policy.from_dict(doc["after"])  # reject a policy that can't expire cleanly
        self.policy, self._policy_doc = new, doc
        self.record({"event": "policy_loaded", "mode": new.mode,
                     "allow": new.allow, "secrets": [s.name for s in new.secrets]})

    # logging -------------------------------------------------------------

    def record(self, entry: dict[str, Any]) -> None:
        entry = {"ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                 "workbench": self.policy.workbench, **entry}
        line = json.dumps(entry, separators=(",", ":"))
        with self._log_lock:
            try:
                with open(self.log_path, "a", encoding="utf-8") as f:
                    f.write(line + "\n")
            except OSError as e:
                log.error(f"cannot write egress log: {e}")
        log.info(line)

    # kill switch ---------------------------------------------------------

    def _lock_path(self) -> str:
        return os.path.join(os.path.dirname(self.log_path), LOCK_FILE)

    def strike(self, kind: str) -> None:
        """Count a blocked attempt, and lock the workbench at the limit."""
        limit, what = STRIKE_LIMITS[kind]
        now, times = time.monotonic(), self._strikes[kind]
        times.append(now)
        while now - times[0] > STRIKE_WINDOW:
            times.popleft()
        if len(times) >= limit and not self.locked:
            self.lock_down(f"{len(times)} {what} within {int(STRIKE_WINDOW // 60)} minutes")

    def lock_down(self, reason: str) -> None:
        self.locked = True  # first, so it holds even if the file can't be saved
        self.record({"event": "lockdown", "reason": reason})
        path = self._lock_path()
        try:
            with open(path + ".tmp", "w", encoding="utf-8") as f:
                json.dump({"at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                           "run": self.policy.agent.get("run"), "reason": reason}, f)
                f.flush()
                os.fsync(f.fileno())
            os.replace(path + ".tmp", path)
        except OSError as e:
            # A restart would unlock it, so keep running. Open passthrough
            # connections stay open until the containers are stopped.
            log.error(f"cannot save the lock, not restarting: {e}")
            return
        # Tunnels that are passed through never reach our hooks again, so end
        # the process to cut them. Podman restarts it, still locked. The delay
        # lets the agent see why.
        asyncio.get_running_loop().call_later(1.0, self.exit, 1)

    # hooks ---------------------------------------------------------------

    def http_connect(self, flow: http.HTTPFlow) -> None:
        if self.lab_org:
            flow.metadata["lab"] = True
        self.reload()
        host, port = norm_host(flow.request.host), flow.request.port
        base = {"event": "connect", "host": host, "port": port,
                "client": flow.client_conn.peername[0] if flow.client_conn.peername else None}
        if self.locked:
            self.record({**base, "action": "deny", "why": "locked"})
            deny(flow, 403, LOCKED)
            return
        # A host name can carry data too, for example "<secret>.example.com".
        if decoys.found((n.lower() for n in self.decoys), host, {}, ()):  # host is lower case
            self.decoy_seen(flow, {**base, "host": "(hidden)"}, "a host name")
            return
        if self.policy.mode != "log" and port not in self.policy.connect_ports:
            self.record({**base, "action": "deny", "why": "port"})
            deny(flow, 403, f"port {port} is not allowed (HTTPS on 443 only)")
            return
        if not self.policy.host_allowed(host):
            self.record({**base, "action": "deny", "why": "host"})
            deny(flow, 403, f"{host} is not on this workbench's allowlist")
            return
        secret = self.policy.secret_for(host)
        action = "intercept" if secret else "passthrough"
        self.record({**base, "action": action, **({"secret": secret.name} if secret else {})})

    def tls_clienthello(self, data: tls.ClientHelloData) -> None:
        server = data.context.server.address
        host = norm_host(server[0]) if server else (data.client_hello.sni or "")
        if not self.policy.secret_for(host):
            data.ignore_connection = True  # pass through without decrypting

    async def request(self, flow: http.HTTPFlow) -> None:
        if self.lab_org:
            flow.metadata["lab"] = True
        self.reload()
        req = flow.request
        host = norm_host(req.host)
        path_only = req.path.split("?", 1)[0]
        base = {"event": "request", "method": req.method, "host": host,
                "port": req.port, "path": path_only, "scheme": req.scheme}

        if self.locked:
            # The path could hold what got it locked.
            self.record({**base, "path": "(hidden)", "action": "deny", "why": "locked"})
            deny(flow, 403, LOCKED)
            return

        # Checked before anything else uses the request.
        if self.decoys:
            raw = None if req.stream else req.raw_content
            bodies = [raw]
            if raw and req.headers.get("content-encoding"):
                bodies.append(req.get_content(strict=False))
            if decoys.found(self.decoys, f"{host}{req.path}", req.headers, bodies):
                self.decoy_seen(flow, base, host)
                return

        if host == AGENT_HOST and self.lab_org:
            deny(flow, 404, "there are no access requests in the lab: nobody approves anything")
            return
        if host == AGENT_HOST:
            # Answered here in every mode, never forwarded.
            body = None if req.stream else req.get_content(strict=False)
            status, answer = self.agent_api.handle(
                req.method, req.path, body, self.policy.agent, self.policy.host_allowed)
            flow.response = http.Response.make(
                status, json.dumps(answer).encode() if answer is not None else b"",
                {"Content-Type": "application/json"} if answer is not None else {})
            return

        if req.scheme == "http":
            if self.policy.mode != "log" and req.port not in self.policy.http_ports:
                self.record({**base, "action": "deny", "why": "port"})
                deny(flow, 403, f"port {req.port} is not allowed")
                return
            if not self.policy.host_allowed(host):
                self.record({**base, "action": "deny", "why": "host"})
                deny(flow, 403, f"{host} is not on this workbench's allowlist")
                return
            # Never inject over plain HTTP.
            self.record({**base, "action": "allow"})
            return

        # Decrypted HTTPS: only bound hosts reach here.
        bound = self.policy.secrets_for(host)
        if not bound:
            self.record({**base, "action": "allow"})
            return
        if norm_host(req.pretty_host) != host:
            self.record({**base, "action": "deny", "why": "host-header"})
            deny(flow, 421, "Host header does not match the connection")
            return
        body = None if req.stream else req.raw_content
        if github_guard.is_github(host):
            # First, so that a credential in the path isn't logged below.
            kind = leak_check.check(req.path, req.headers, body)
            if kind:
                self.record({**base, "path": "(hidden)", "action": "deny",
                             "why": "credential-leak", "kind": kind})
                deny(flow, 403, f"this request seems to contain a credential ({kind}), so it was "
                                "not sent. Remove the value, and don't send it in another form. "
                                "Repeated attempts lock this workbench")
                self.strike("leak")
                return
            if self.lab_org:
                why = lab_guard.check(req.method, host, req.path, req.headers, body,
                                      self.lab_org)
            else:
                why = github_guard.check(req.method, host, req.path, req.headers, body)
            if why:
                self.record({**base, "action": "deny", "why": "github-write", "reason": why[:300]})
                deny(flow, 403, why)
                self.strike("refused")
                return
        if body is not None and req.headers.get("content-encoding"):
            body = req.get_content(strict=False)
        model_api = any(s.model_api for s in bound)
        if model_api and self.ceiling and req.method == "POST" \
                and path_only.startswith("/v1/messages"):
            why = self.ceiling.refusal()
            if why:
                self.record({**base, "action": "deny", "why": "usage-ceiling"})
                deny(flow, 429, why)
                return
            if path_only == "/v1/messages":
                flow.metadata["lab_usage"] = True  # its reply carries the reading
        if model_api:
            for h in ("authorization", "x-api-key"):
                if h in req.headers and not any(
                        s.header == h and contains_placeholder(req.headers[h], s.placeholder)
                        for s in bound):
                    self.record({**base, "action": "deny", "why": "other-credential"})
                    deny(flow, 403, f"only this workbench's own credentials may be used on {host}")
                    return
            # So that the reply can be scrubbed while it streams.
            req.headers["accept-encoding"] = "identity"
        # Every bound credential's rules apply on its hosts, used or not.
        for s in bound:
            for rule in s.deny:
                if rule_denies(rule, req.method, req.path, body):
                    self.record({**base, "action": "deny", "why": "rule", "rule": rule})
                    deny(flow, 403, rule.get("why") or
                         f"{req.method} {path_only} is blocked for {s.name}")
                    if github_guard.is_github(host):
                        self.strike("refused")
                    return

        secret = next((s for s in bound
                       if s.header in req.headers
                       and contains_placeholder(req.headers[s.header], s.placeholder)), None)
        if secret is None:
            self.record({**base, "action": "allow", "secret": bound[0].name, "injected": False})
            return

        repo = github_repo_of(host, req.path)
        group_repo = repo
        if secret.repos and repo and repo not in secret.repos:
            self.record({**base, "action": "deny", "why": "repo", "repo": repo})
            deny(flow, 403, f"the {secret.name} credential does not cover {repo}")
            return
        if (repo is None and isinstance(secret.source, GitHubAppSource)
                and path_only == "/graphql"):
            try:
                group_repo = await self.graphql_repo(secret, body)
            except SecretError as e:
                self.record({**base, "action": "deny", "why": "repo", "error": str(e)})
                deny(flow, 403, str(e))
                return
            if group_repo:
                repo = group_repo

        try:
            real = await asyncio.to_thread(secret.source.get, group_repo)
        except SecretError as e:
            self.record({**base, "action": "deny", "why": "secret-unavailable",
                         "error": str(e)})
            deny(flow, 503, f"credential {secret.name} is unavailable")
            return
        new_value = replace_placeholder(req.headers[secret.header], secret.placeholder, real)
        assert new_value is not None
        req.headers[secret.header] = new_value
        flow.metadata["wb_secret"] = (secret.placeholder, real)
        flow.metadata["wb_stream"] = model_api
        self.record({**base, "action": "inject", "secret": secret.name,
                     **({"repo": repo} if repo else {})})

    async def graphql_repo(self, secret: Secret, body: bytes | None) -> str | None:
        """The one repository (permission group) a GraphQL request targets.

        Only needed when the source has several groups. Raises SecretError
        when the request touches a repository outside the workbench or spans
        groups with different permissions. None means "no repository named":
        the first group's token is used, and its own scope still applies.
        """
        src = secret.source
        assert isinstance(src, GitHubAppSource)
        if len(src.groups) < 2 and not secret.repos:
            return None
        repos, nodes = graphql_targets(body)
        if len(src.groups) >= 2:
            for node in sorted(nodes):
                if node not in self._node_repo:
                    found = None
                    for tok in await asyncio.to_thread(src.all_tokens):
                        found = await asyncio.to_thread(self.resolve_node, tok, node)
                        if found:
                            break
                    self._node_repo[node] = found
                if self._node_repo[node]:
                    repos.add(self._node_repo[node])  # type: ignore[arg-type]
        outside = sorted(r for r in repos if secret.repos and r not in secret.repos)
        if outside:
            raise SecretError(f"the {secret.name} credential does not cover {outside[0]}")
        groups = {src.group_of(r) for r in repos}
        if len(groups) > 1:
            raise SecretError("this request spans repositories with different permissions; "
                              "send one request per repository")
        return sorted(repos)[0] if repos else None

    @staticmethod
    def _scrub_headers(flow: http.HTTPFlow, placeholder: str, real: str) -> None:
        assert flow.response is not None
        for k, v in list(flow.response.headers.items(multi=True)):
            if real in v:
                flow.response.headers[k] = v.replace(real, placeholder)

    def responseheaders(self, flow: http.HTTPFlow) -> None:
        """Stream the model API's events instead of waiting for the whole reply."""
        if flow.metadata.get("lab_usage") and self.ceiling and flow.response is not None \
                and 200 <= flow.response.status_code < 300:
            self.ceiling.observe(flow.response.headers)
            now = time.time()
            if now - self._usage_logged >= 60:
                self._usage_logged = now
                st = self.ceiling.status()
                self.record({"event": "usage",
                             "readable": st["unreadable_since"] is None,
                             "windows": {k: w["used"] for k, w in st["windows"].items()},
                             "resets": {k: w["resets_at"] for k, w in st["windows"].items()},
                             "limits": st["limits"], "night": st["night"]})
        pair = flow.metadata.get("wb_secret")
        if not pair or not flow.metadata.get("wb_stream") or flow.response is None:
            return
        h = flow.response.headers
        # Anything else is buffered, then decoded and scrubbed in response().
        if (not h.get("content-type", "").lower().startswith("text/event-stream")
                or "content-encoding" in h or "content-length" in h):
            return
        placeholder, real = pair
        self._scrub_headers(flow, placeholder, real)  # sent before response()
        flow.response.stream = stream_scrubber(real, placeholder)

    def response(self, flow: http.HTTPFlow) -> None:
        """Never let a real credential flow back into the workbench."""
        pair = flow.metadata.get("wb_secret")
        if not pair or flow.response is None:
            return
        placeholder, real = pair
        self._scrub_headers(flow, placeholder, real)
        if flow.response.raw_content is not None and not flow.response.stream:
            try:
                body = flow.response.get_content(strict=False)
            except ValueError:
                body = None
            if body and real.encode() in body:
                flow.response.set_content(body.replace(real.encode(), placeholder.encode()))
                self.record({"event": "scrubbed", "host": norm_host(flow.request.host),
                             "path": flow.request.path.split("?", 1)[0]})


addons = [Gateway()]
