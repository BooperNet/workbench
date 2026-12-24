"""Workbench previews: a mitmproxy addon for the router and each workbench's sidecar.

A workbench can show a web server it runs (a dev server, say) at
``https://pv-<name>.<domain>``, behind Cloudflare Access. Nothing reaches into
a workbench's network except through its own sidecar:

  cloudflared ─▶ wb-preview-router ─▶ wb-<name>-preview ─▶ wb-<name>-workbench:<port>
                 (tunnel network)     (tunnel + wb-<name>)   (wb-<name>, internal)

- **Router** (``preview_role=router``): one for all workbenches, on the tunnel
  network only. It holds no secrets. It sends ``pv-<name>.<domain>`` to that
  workbench's sidecar and answers 404 to anything else. It never joins a
  workbench's network, so one workbench can't reach another's preview.
- **The autonomous lab** shows its services at ``lab-<name>.<domain>``. The
  router sends all of them to one more sidecar, ``wb-lab-preview``
  (``preview_lab_domain`` set), which accepts any ``lab-<name>`` host, checks
  the user the same way, and passes the request on to the lab's ingress with
  its Host header, so the lab can route by name:

  cloudflared ─▶ wb-preview-router ─▶ wb-lab-preview ─▶ host.containers.internal:8480
                                                        (the Mac, forwarded by Lima to
                                                        the lab VM's ingress)

- **Sidecar** (``preview_role=sidecar``): one per workbench with a preview on,
  in reverse mode to that workbench's port. It verifies the Access JWT
  itself (signature, issuer, audience, email allowlist), so anything else on
  the tunnel network gets a 403, and so does the workbench itself. It then
  removes Access's headers and cookies, so code in the workbench never sees
  the user's token, and drops ``Set-Cookie`` headers with a ``Domain``
  (cookies for the user's other services). The lab's sidecar also sets
  ``X-Lab-User``, an opaque ID of the signed-in user, so lab apps can tell
  users apart without seeing their email.

  One lab host can be **shared** (``preview_shared_host``): it has its own
  Access application, whose policy says who may open it, so there the sidecar
  checks that application's audience and no email list. Every other host
  still needs the previews application's token and an email on the list.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import logging
import re
import threading
import time
import urllib.request
from typing import Any

log = logging.getLogger(__name__)

NAME_RE = r"[a-z][a-z0-9-]{0,19}"
PREFIX = "pv-"
LAB_PREFIX = "lab-"
LAB_SIDECAR = "wb-lab-preview"
USER_HEADER = "x-lab-user"
SIDECAR_PORT = 8080
LEEWAY = 60  # seconds of clock skew allowed on exp and nbf
KEYS_TTL = 3600
KEYS_RETRY = 30  # at most one fetch this often for an unknown key ID
MAX_TOKEN = 8192


class AuthError(Exception):
    """The request isn't from an allowed, signed-in user. Never shown in detail."""


def route(host_header: str | None, domain: str) -> str | None:
    """The sidecar for a preview host name, or None if it isn't one."""
    host = (host_header or "").split(":", 1)[0]
    m = re.fullmatch(rf"{PREFIX}({NAME_RE})\.{re.escape(domain.lower())}", host.lower())
    if m:
        return f"wb-{m.group(1)}-preview"
    return LAB_SIDECAR if is_lab_host(host, domain) else None


def is_lab_host(host: str, domain: str) -> bool:
    return re.fullmatch(rf"{LAB_PREFIX}{NAME_RE}\.{re.escape(domain.lower())}",
                        host.lower()) is not None


def b64url(s: str) -> bytes:
    if not re.fullmatch(r"[A-Za-z0-9_-]*", s):
        raise AuthError("bad encoding")
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def user_id(email: str) -> str:
    """A stable ID for the signed-in user that doesn't hand lab code the email."""
    return hashlib.sha256(f"boopernet-lab-user:{email}".encode()).hexdigest()[:32]


def strip_cookies(value: str) -> str:
    """A Cookie header without Cloudflare's (CF_Authorization and the others)."""
    kept = [c.strip() for c in value.split(";")
            if c.strip() and not c.strip().startswith("CF_")]
    return "; ".join(kept)


def has_domain(set_cookie: str) -> bool:
    """Whether a Set-Cookie header would reach other hosts (a Domain attribute)."""
    return any(a.strip().lower().startswith("domain") for a in set_cookie.split(";")[1:])


class Keys:
    """The team's signing keys (JWKS), fetched when a token names an unknown one."""

    def __init__(self, url: str, fetch: Any = None):
        self.url = url
        self._fetch = fetch or self._download
        self._keys: dict[str, Any] = {}
        self._at = 0.0
        self._tried = 0.0
        self._lock = threading.Lock()

    def _download(self) -> dict[str, Any]:
        req = urllib.request.Request(self.url, headers={"User-Agent": "wb-preview"})
        with urllib.request.urlopen(req, timeout=10) as r:  # noqa: S310 - fixed https URL
            return json.loads(r.read(1 << 20))

    def _load(self, doc: dict[str, Any]) -> dict[str, Any]:
        from cryptography.hazmat.primitives.asymmetric import rsa
        out = {}
        for k in doc.get("keys", []):
            if k.get("kty") != "RSA" or not isinstance(k.get("kid"), str):
                continue
            n = int.from_bytes(b64url(k["n"]), "big")
            e = int.from_bytes(b64url(k["e"]), "big")
            out[k["kid"]] = rsa.RSAPublicNumbers(e, n).public_key()
        return out

    def known(self, kid: str, now: float) -> bool:
        return kid in self._keys and now - self._at < KEYS_TTL

    def refresh(self, now: float) -> None:
        """Blocking; call it off the event loop."""
        with self._lock:
            if now - self._tried < KEYS_RETRY:
                return
            self._tried = now
            try:
                keys = self._load(self._fetch())
            except Exception as e:  # noqa: BLE001 - any failure keeps the old keys
                log.warning("preview: couldn't fetch Access keys: %s", e)
                return
            if keys:
                self._keys, self._at = keys, now

    def get(self, kid: str) -> Any:
        return self._keys.get(kid)


def verify(token: str, keys: Keys, issuer: str, audience: str, emails: set[str] | None,
           now: float) -> str:
    """The signed-in user's email, if the Access token is valid for this app."""
    from cryptography.exceptions import InvalidSignature
    from cryptography.hazmat.primitives import hashes
    from cryptography.hazmat.primitives.asymmetric import padding
    if not token or len(token) > MAX_TOKEN or token.count(".") != 2:
        raise AuthError("no token")
    head_b, body_b, sig_b = token.split(".")
    try:
        head = json.loads(b64url(head_b))
        body = json.loads(b64url(body_b))
    except (ValueError, UnicodeDecodeError) as e:
        raise AuthError("bad token") from e
    if not isinstance(head, dict) or not isinstance(body, dict) or head.get("alg") != "RS256":
        raise AuthError("bad token")
    key = keys.get(str(head.get("kid")))
    if key is None:
        raise AuthError("unknown key")
    try:
        key.verify(b64url(sig_b), f"{head_b}.{body_b}".encode(), padding.PKCS1v15(), hashes.SHA256())
    except InvalidSignature as e:
        raise AuthError("bad signature") from e
    if body.get("iss") != issuer:
        raise AuthError("wrong issuer")
    aud = body.get("aud")
    if audience not in (aud if isinstance(aud, list) else [aud]):
        raise AuthError("wrong audience")
    exp, nbf = body.get("exp"), body.get("nbf", 0)
    if not isinstance(exp, (int, float)) or exp + LEEWAY < now:
        raise AuthError("expired")
    if not isinstance(nbf, (int, float)) or nbf - LEEWAY > now:
        raise AuthError("not yet valid")
    email = str(body.get("email") or "").lower()
    if not email or (emails is not None and email not in emails):
        raise AuthError("email not allowed")
    return email


def read_list(path: str) -> set[str]:
    with open(path, encoding="utf-8") as f:
        return {e.strip().lower() for e in re.split(r"[\s,]+", f.read()) if e.strip()}


def read_one(path: str) -> str:
    with open(path, encoding="utf-8") as f:
        return f.read().strip()


class Preview:
    def __init__(self) -> None:
        self.keys: Keys | None = None
        self.audience = ""
        self.emails: set[str] = set()
        self.shared_audience = ""

    def load(self, loader: Any) -> None:
        loader.add_option("preview_role", str, "", "router or sidecar")
        loader.add_option("preview_domain", str, "", "router: the domain under pv-<name>.")
        loader.add_option("preview_host", str, "", "sidecar: its own host name")
        loader.add_option("preview_lab_domain", str, "",
                          "lab sidecar: accept every lab-<name>.<this domain> host instead")
        loader.add_option("preview_shared_host", str, "",
                          "lab sidecar: the host with its own Access application")
        loader.add_option("preview_shared_aud_file", str, "/run/secrets/shared_aud", "lab sidecar")
        loader.add_option("preview_team", str, "", "sidecar: the Access team domain")
        loader.add_option("preview_aud_file", str, "/run/secrets/access_aud", "sidecar")
        loader.add_option("preview_emails_file", str, "/run/secrets/allowed_emails", "sidecar")

    def configure(self, updated: set[str]) -> None:
        from mitmproxy import ctx
        o = ctx.options
        if o.preview_role not in ("router", "sidecar"):
            raise ValueError("preview_role must be router or sidecar")
        if o.preview_role == "router" and not o.preview_domain:
            raise ValueError("the router needs preview_domain")
        if o.preview_role == "sidecar":
            if not ((o.preview_host or o.preview_lab_domain) and o.preview_team):
                raise ValueError("a sidecar needs preview_host (or preview_lab_domain) "
                                 "and preview_team")
            if o.preview_host and o.preview_lab_domain:
                raise ValueError("a sidecar has preview_host or preview_lab_domain, not both")
            if o.preview_shared_host:
                if not o.preview_lab_domain:
                    raise ValueError("only the lab sidecar has a shared host")
                self.shared_audience = read_one(o.preview_shared_aud_file)
                if not self.shared_audience:
                    raise ValueError("the shared host's Access AUD must not be empty")
            self.audience = read_one(o.preview_aud_file)
            self.emails = read_list(o.preview_emails_file)
            if not self.audience or not self.emails:
                raise ValueError("the Access AUD and the email list must not be empty")
            if self.keys is None:
                self.keys = Keys(f"https://{o.preview_team}/cdn-cgi/access/certs")

    async def requestheaders(self, flow: Any) -> None:
        from mitmproxy import ctx, http
        if ctx.options.preview_role == "router":
            target = route(flow.request.host_header, ctx.options.preview_domain)
            if target is None:
                flow.response = http.Response.make(404, b"No such preview.\n",
                                                   {"content-type": "text/plain"})
                return
            host = flow.request.host_header
            flow.request.scheme, flow.request.port = "http", SIDECAR_PORT
            flow.request.host = target
            flow.request.host_header = host  # setting .host replaced it
            return
        # sidecar
        req = flow.request
        # cloudflared and the router speak HTTP/1. A request that claims another
        # version has its host read from the request line, not the Host header.
        if req.http_version not in ("HTTP/1.0", "HTTP/1.1"):
            flow.response = http.Response.make(400, b"HTTP/1.1 only.\n", {"content-type": "text/plain"})
            return
        host = (req.host_header or "").split(":", 1)[0].lower()
        if ctx.options.preview_lab_domain:
            allowed = is_lab_host(host, ctx.options.preview_lab_domain)
        else:
            allowed = host == ctx.options.preview_host
        if not allowed:
            flow.response = http.Response.make(404, b"No such preview.\n", {"content-type": "text/plain"})
            return
        # An absolute-form request line carries its own host, which would be passed
        # on beside the Host checked here. Forward only the Host header.
        req.authority = ""
        token = req.headers.get("cf-access-jwt-assertion", "")
        try:
            assert self.keys is not None
            kid = self._kid(token)
            now = time.time()
            if kid and not self.keys.known(kid, now):
                await asyncio.to_thread(self.keys.refresh, now)
            audience, emails = self.audience, self.emails
            if ctx.options.preview_shared_host and host == ctx.options.preview_shared_host.lower():
                audience, emails = self.shared_audience, None
            email = verify(token, self.keys, f"https://{ctx.options.preview_team}",
                           audience, emails, now)
        except AuthError as e:
            log.info("preview: refused %s %s: %s", req.method, req.path[:200], e)
            flow.response = http.Response.make(403, b"Sign in through Cloudflare Access.\n",
                                               {"content-type": "text/plain"})
            return
        for name in [k for k in req.headers if k.lower().startswith("cf-access-")]:
            req.headers.pop(name, None)
        # Only this proxy says who is signed in. The lab's apps get an opaque ID.
        req.headers.pop(USER_HEADER, None)
        if ctx.options.preview_lab_domain:
            req.headers[USER_HEADER] = user_id(email)
        cookies = [strip_cookies(c) for c in req.headers.get_all("cookie")]
        req.headers.set_all("cookie", [c for c in cookies if c])
        req.headers["x-forwarded-proto"] = "https"
        req.headers["x-forwarded-host"] = host

    @staticmethod
    def _kid(token: str) -> str | None:
        try:
            head = json.loads(b64url(token.split(".", 1)[0]))
            return str(head.get("kid")) if isinstance(head, dict) else None
        except (ValueError, UnicodeDecodeError, AuthError):
            return None

    def responseheaders(self, flow: Any) -> None:
        from mitmproxy import ctx
        if ctx.options.preview_role != "sidecar" or flow.response is None:
            return
        cookies = flow.response.headers.get_all("set-cookie")
        kept = [c for c in cookies if not has_domain(c)]
        if len(kept) != len(cookies):
            log.info("preview: dropped %d Set-Cookie header(s) with a Domain", len(cookies) - len(kept))
            flow.response.headers.set_all("set-cookie", kept)


addons = [Preview()]
