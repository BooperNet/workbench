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
- On bound hosts, a placeholder in the Authorization header is replaced with
  the real credential. GitHub credentials are additionally limited to the
  workbench's repositories (best effort: REST and git paths; GraphQL relies on
  the token's own scope).
- Every decision is appended to ``/logs/egress.jsonl``.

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
from dataclasses import dataclass, field
from typing import Any

from mitmproxy import ctx, http, tls

log = logging.getLogger(__name__)

DEFAULT_POLICY = "/run/gateway/policy.json"  # pushed live by wb (tmpfs)
SEED_POLICY = "/etc/gateway/policy.json"  # host copy, used until a push
DEFAULT_LOG = "/logs/egress.jsonl"
GITHUB_API = "https://api.github.com"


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

    def get(self) -> str:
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
    """Short-lived installation tokens limited to repositories and permissions."""

    def __init__(
        self,
        app_id: str,
        installation_id: str,
        key_path: str,
        repositories: list[str],
        permissions: dict[str, str],
        api: str = GITHUB_API,
    ):
        self.app_id = str(app_id)
        self.installation_id = str(installation_id)
        self.key_path = key_path
        self.repositories = repositories
        self.permissions = permissions
        self.api = api
        self._token: str | None = None
        self._expires = 0.0
        self._lock = threading.Lock()

    def get(self) -> str:
        with self._lock:
            if self._token and time.time() < self._expires - 300:
                return self._token
            self._token, self._expires = self._mint()
            log.info("minted GitHub installation token for %s", self.repositories)
            return self._token

    def _mint(self) -> tuple[str, float]:
        try:
            with open(self.key_path, "rb") as f:
                key = f.read()
        except OSError as e:
            raise SecretError(f"cannot read GitHub App key: {e}") from e
        body = {"permissions": self.permissions}
        if self.repositories:
            body["repositories"] = self.repositories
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


@dataclass
class Secret:
    name: str
    placeholder: str
    hosts: list[str]
    source: Any
    repos: list[str] = field(default_factory=list)  # "owner/name", lower-case
    deny: list[dict[str, str]] = field(default_factory=list)

    def bound_to(self, host: str) -> bool:
        return any(host_matches(host, h) for h in self.hosts)


def make_source(spec: dict[str, Any]) -> Any:
    kind = spec.get("type")
    if kind == "file":
        return FileSource(spec["path"])
    if kind == "github_app":
        return GitHubAppSource(
            app_id=spec["app_id"],
            installation_id=spec["installation_id"],
            key_path=spec["key_path"],
            repositories=list(spec.get("repositories", [])),
            permissions=dict(spec.get("permissions", {})),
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
            )
            for s in d.get("secrets", [])
        ]
        for s in secrets:
            if len(s.placeholder) < 12:
                raise ValueError(f"placeholder for {s.name} is too short")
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
        )

    def secret_for(self, host: str) -> Secret | None:
        for s in self.secrets:
            if s.bound_to(host):
                return s
        return None

    def host_allowed(self, host: str) -> bool:
        if self.mode == "log":
            return True
        if self.secret_for(host):
            return True
        if is_ip(host):
            return host in self.allow
        return any(host_matches(host, p) for p in self.allow)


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


# --------------------------------------------------------------------------
# Addon


def deny(flow: http.HTTPFlow, status: int, reason: str) -> None:
    msg = (
        f"workbench gateway: {reason}\n"
        "Ask the user for access instead of working around this block.\n"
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
        self._policy_checked = 0.0
        self._log_lock = threading.Lock()

    # options -------------------------------------------------------------

    def load(self, loader: Any) -> None:
        loader.add_option("gateway_policy", str, DEFAULT_POLICY, "Live policy JSON path")
        loader.add_option("gateway_policy_seed", str, SEED_POLICY,
                          "Policy used while the live path does not exist")
        loader.add_option("gateway_log", str, DEFAULT_LOG, "Egress log path (JSONL)")

    def configure(self, updated: set[str]) -> None:
        if "gateway_log" in updated:
            self.log_path = ctx.options.gateway_log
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
        try:
            try:
                with open(self.policy_path, "rb") as f:
                    raw = f.read()
            except FileNotFoundError:
                with open(self.seed_path, "rb") as f:
                    raw = f.read()
        except OSError as e:
            log.warning(f"policy unreadable, keeping the current one: {e}")
            return
        if raw == self._policy_raw:
            return
        try:
            new = Policy.from_dict(json.loads(raw))
        except (ValueError, KeyError, TypeError) as e:
            log.error(f"invalid policy, keeping the current one: {e}")
            self._policy_raw = raw
            return
        self.policy = new
        self._policy_raw = raw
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

    # hooks ---------------------------------------------------------------

    def http_connect(self, flow: http.HTTPFlow) -> None:
        self.reload()
        host, port = norm_host(flow.request.host), flow.request.port
        base = {"event": "connect", "host": host, "port": port,
                "client": flow.client_conn.peername[0] if flow.client_conn.peername else None}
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
        self.reload()
        req = flow.request
        host = norm_host(req.host)
        path_only = req.path.split("?", 1)[0]
        base = {"event": "request", "method": req.method, "host": host,
                "port": req.port, "path": path_only, "scheme": req.scheme}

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
        secret = self.policy.secret_for(host)
        if secret is None:
            self.record({**base, "action": "allow"})
            return
        if norm_host(req.pretty_host) != host:
            self.record({**base, "action": "deny", "why": "host-header"})
            deny(flow, 421, "Host header does not match the connection")
            return
        body = None if req.stream else req.raw_content
        if body is not None and req.headers.get("content-encoding"):
            body = req.get_content(strict=False)
        for rule in secret.deny:
            if rule_denies(rule, req.method, req.path, body):
                self.record({**base, "action": "deny", "why": "rule", "rule": rule})
                deny(flow, 403, rule.get("why") or
                     f"{req.method} {path_only} is blocked for {secret.name}")
                return

        auth = req.headers.get("authorization")
        if not auth or not contains_placeholder(auth, secret.placeholder):
            self.record({**base, "action": "allow", "secret": secret.name, "injected": False})
            return

        repo = github_repo_of(host, req.path)
        if secret.repos and repo and repo not in secret.repos:
            self.record({**base, "action": "deny", "why": "repo", "repo": repo})
            deny(flow, 403, f"the {secret.name} credential does not cover {repo}")
            return

        try:
            real = await asyncio.to_thread(secret.source.get)
        except SecretError as e:
            self.record({**base, "action": "deny", "why": "secret-unavailable",
                         "error": str(e)})
            deny(flow, 503, f"credential {secret.name} is unavailable")
            return
        new_auth = replace_placeholder(auth, secret.placeholder, real)
        assert new_auth is not None
        req.headers["authorization"] = new_auth
        flow.metadata["wb_secret"] = (secret.placeholder, real)
        self.record({**base, "action": "inject", "secret": secret.name,
                     **({"repo": repo} if repo else {})})

    def response(self, flow: http.HTTPFlow) -> None:
        """Never let a real credential flow back into the workbench."""
        pair = flow.metadata.get("wb_secret")
        if not pair or flow.response is None:
            return
        placeholder, real = pair
        for k, v in list(flow.response.headers.items(multi=True)):
            if real in v:
                flow.response.headers[k] = v.replace(real, placeholder)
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
