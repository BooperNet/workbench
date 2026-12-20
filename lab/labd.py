#!/usr/bin/env python3
"""labd: runs the autonomous lab inside its VM (autonomous lab plan, step 4).

Root runs this, never the `lab` user: from the lab-tick timer every few
minutes, and from `bin/lab` on the Mac through `limactl shell`. It owns:

  /etc/lab/config.json   org, App IDs, limits (written by `bin/lab deploy`)
  /etc/lab/charter.md    the user's charter        (`bin/lab charter`)
  /etc/lab/note.md       the user's current note   (`bin/lab note`)
  /etc/lab/stopped       exists while the lab is stopped (`bin/lab stop`)
  /var/lib/lab-library/  the user's library: reference files runs can read
                         at /library but never change (`bin/lab library`)
  /var/lib/lab/          the gateway's CA and log, finished runs' logs (and
                         each run's model and tier), and next.json: the
                         hand-off the last run asked for
  root Podman            the gateway container `lab-gw` and its secrets
                         lab_github_app_key and lab_claude_token

Agents get only the `lab` user's rootless Podman. Each run is one container
there (`lab-run-<id>`), with the gateway as its only way out.
"""

from __future__ import annotations

import argparse
import json
import os
import pwd
import re
import subprocess
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

ETC = Path("/etc/lab")
STATE = Path("/var/lib/lab")
PUBLIC_CA = Path("/usr/local/share/lab/gateway-ca.pem")  # readable by lab's runs
SRC = Path("/usr/local/lib/lab/src")  # this repo's lab/, gateway/ and image/
STOPPED = ETC / "stopped"
GW = "lab-gw"
GW_IMAGE = "localhost/lab-gateway:latest"
BASE_IMAGE = "localhost/lab-workbench-base:latest"
RUN_IMAGE = "localhost/lab-workbench:latest"
GW_PORT = 3128
LAB_USER = "lab"
RUN_LABEL = "dev.boopernet.lab.run"
SECRET_APP_KEY = "lab_github_app_key"
SECRET_CLAUDE = "lab_claude_token"
GITHUB_PH = "wb-placeholder-github"
CLAUDE_PH = "wb-placeholder-claude_code"
INGRESS_PORT = 8480
# Reference files from the user (rulebooks and the like), with index.json.
# Root's, readable by `lab`; runs get it read-only at /library.
LIBRARY = Path("/var/lib/lab-library")

ALLOW = [
    # Claude Code
    "api.anthropic.com", "statsig.anthropic.com", "claude.ai", "platform.claude.com",
    # GitHub (the API and git are decrypted and checked by lab_guard)
    "github.com", "api.github.com", "uploads.github.com", "codeload.github.com",
    "objects.githubusercontent.com", "raw.githubusercontent.com",
    "release-assets.githubusercontent.com",
    # packages
    "registry.npmjs.org", "pypi.org", "files.pythonhosted.org",
    "proxy.golang.org", "sum.golang.org", "crates.io", "static.crates.io", "index.crates.io",
    # container images
    "registry-1.docker.io", "auth.docker.io", "production.cloudflare.docker.com",
    "ghcr.io", "pkg-containers.githubusercontent.com", "quay.io", "*.quay.io",
    # Debian and Alpine packages inside images
    "deb.debian.org", "security.debian.org", "dl-cdn.alpinelinux.org",
    # Browsers for Playwright tests. `npx playwright install` is redirected to
    # storage.googleapis.com, which isn't allowed: any bucket there could take
    # uploads. Microsoft's registry has Playwright images with the browsers in
    # (mcr.microsoft.com/playwright:v<version>); pulls only, its blobs on *.data.
    "cdn.playwright.dev", "playwright.download.prss.microsoft.com",
    "mcr.microsoft.com", "*.data.mcr.microsoft.com",
    # Map data for the charter (read-only data hosts): OSM extracts, Planetiler's
    # water polygons and Natural Earth, Valhalla's elevation tiles (one public
    # bucket), Kartverket's map cache, map fonts, and Statens vegvesen's NVDB
    # read API (traffic volume and road width; read-only, no storage, bike#181)
    "download.geofabrik.de", "osmdata.openstreetmap.de", "naciscdn.org",
    "elevation-tiles-prod.s3.amazonaws.com", "elevation-tiles-prod.s3.us-east-1.amazonaws.com",
    "cache.kartverket.no", "protomaps.github.io", "nvdbapiles.atlas.vegvesen.no",
    # Openly licensed game data and art for the tabletop engine: Open5e's
    # read-only API (SRD 5.2 among others, as JSON) and game-icons.net's
    # CC-BY icons. Neither takes uploads.
    "api.open5e.com", "game-icons.net",
]


class LabError(Exception):
    pass


def sh(*args: str, check: bool = True, capture: bool = True, input: str | None = None,
       timeout: float | None = 3600) -> subprocess.CompletedProcess:
    return subprocess.run(list(args), check=check, text=True, capture_output=capture,
                          input=input, timeout=timeout)


def lab_uid() -> int:
    return pwd.getpwnam(LAB_USER).pw_uid


def as_lab(*args: str, **kw) -> subprocess.CompletedProcess:
    uid = lab_uid()
    return sh("runuser", "-u", LAB_USER, "--", "env", f"XDG_RUNTIME_DIR=/run/user/{uid}",
              f"HOME=/home/{LAB_USER}", *args, **kw)


def config() -> dict:
    try:
        return json.loads((ETC / "config.json").read_text())
    except OSError as e:
        raise LabError("no /etc/lab/config.json; run `bin/lab deploy`") from e


def now_id() -> str:
    return datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")


def log(msg: str) -> None:
    print(f"{datetime.now(timezone.utc).isoformat(timespec='seconds')} {msg}", flush=True)


# --- images ------------------------------------------------------------------------

def cmd_build(_: argparse.Namespace) -> None:
    """Build the gateway and run images from SRC, as root (root has egress),
    and hand the run image to the lab user's storage."""
    sh("podman", "build", "-q", "-t", GW_IMAGE, str(SRC / "gateway"), capture=False)
    sh("podman", "build", "-q", "-t", BASE_IMAGE, str(SRC / "image"), capture=False)
    sh("podman", "build", "-q", "-t", RUN_IMAGE, "--build-arg", f"BASE={BASE_IMAGE}",
       "-f", str(SRC / "lab" / "Containerfile"), str(SRC / "lab"), capture=False)
    save = subprocess.Popen(["podman", "save", RUN_IMAGE], stdout=subprocess.PIPE)
    uid = lab_uid()
    subprocess.run(["runuser", "-u", LAB_USER, "--", "env", f"XDG_RUNTIME_DIR=/run/user/{uid}",
                    "podman", "load", "-q"], stdin=save.stdout, check=True)
    save.wait()
    if save.returncode:
        raise LabError("podman save failed")
    log("images built")


# --- the gateway --------------------------------------------------------------------

def policy(cfg: dict) -> dict:
    return {
        "workbench": "lab",
        "mode": "enforce",
        "allow": ALLOW,
        "secrets": [
            {"name": "github", "placeholder": GITHUB_PH,
             "hosts": ["github.com", "api.github.com", "uploads.github.com"],
             "source": {"type": "github_app", "app_id": cfg["app_id"],
                        "installation_id": cfg["installation_id"],
                        "key_path": "/run/secrets/github_app_key",
                        "groups": [{"repositories": [], "permissions": cfg["permissions"]}]}},
            {"name": "claude_code", "placeholder": CLAUDE_PH, "hosts": ["api.anthropic.com"],
             "model_api": True, "source": {"type": "file", "path": "/run/secrets/claude_token"}},
        ],
    }


def gateway_running() -> bool:
    r = sh("podman", "inspect", GW, "--format", "{{.State.Running}}", check=False)
    return r.returncode == 0 and r.stdout.strip() == "true"


USAGE_FILE = "/etc/gateway/usage.json"  # in the gateway; STATE/gateway/usage.json here


def write_usage_file(cfg: dict) -> bool:
    """The gateway's usage limits from the config. It re-reads them within a
    second, so a change needs no restart. True if they changed."""
    doc = json.dumps({"ceiling": cfg["ceiling"], "night": night_env(cfg) if cfg.get("night") else None}).encode()
    path = STATE / "gateway" / "usage.json"
    if path.exists() and path.read_bytes() == doc:
        return False
    tmp = path.with_name(".usage.json.new")
    tmp.write_bytes(doc)
    tmp.chmod(0o644)  # read by the gateway's unprivileged user; holds no secrets
    tmp.replace(path)
    return True


def start_gateway(cfg: dict) -> None:
    (STATE / "gateway").mkdir(mode=0o700, exist_ok=True)
    pol = STATE / "gateway" / "policy.json"
    pol.write_text(json.dumps(policy(cfg), indent=1))
    pol.chmod(0o644)  # read by the gateway's unprivileged user; holds no secrets
    write_usage_file(cfg)
    for s in (SECRET_APP_KEY, SECRET_CLAUDE):
        if sh("podman", "secret", "exists", s, check=False).returncode != 0:
            raise LabError(f"the Podman secret {s} is missing; run `bin/lab secrets`")
    if gateway_running():
        return
    sh("podman", "rm", "-f", GW, check=False)
    sh("podman", "run", "-d", "--name", GW, "--restart", "always",
       # Its own user namespace: its users map to IDs nobody in the VM has
       # (not `lab`). U gives it its volumes; Z labels them for SELinux.
       "--userns", "auto",
       "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
       "--pids-limit", "512", "--memory", "256m",
       "-p", f"127.0.0.1:{GW_PORT}:8080",
       "-e", f"WB_LAB_ORG={cfg['org']}", "-e", f"WB_USAGE_CEILING={cfg['ceiling']}",
       *(["-e", f"WB_USAGE_NIGHT={night_env(cfg)}"] if cfg.get("night") else []),
       "-e", f"WB_USAGE_FILE={USAGE_FILE}",
       "--tmpfs", "/tmp:size=16m", "--tmpfs", "/run/gateway:size=1m,mode=0700,U",
       "-v", f"{STATE / 'gateway'}:/etc/gateway:ro,Z,U",
       "-v", f"{STATE / 'ca'}:/ca:Z,U", "-v", f"{STATE / 'logs'}:/logs:Z,U",
       "--secret", f"{SECRET_APP_KEY},target=github_app_key,uid=1000,mode=0400",
       "--secret", f"{SECRET_CLAUDE},target=claude_token,uid=1000,mode=0400",
       GW_IMAGE)
    ca = STATE / "ca" / "mitmproxy-ca-cert.pem"
    for _ in range(60):
        if ca.exists() and ca.stat().st_size > 0 and gateway_listening():
            break
        time.sleep(0.5)
    else:
        raise LabError(f"the gateway didn't start; see `podman logs {GW}` in the VM")
    # The runs trust the gateway's CA (the public part only).
    PUBLIC_CA.parent.mkdir(mode=0o755, exist_ok=True)
    PUBLIC_CA.write_bytes(ca.read_bytes())
    PUBLIC_CA.chmod(0o644)
    log("gateway started")


def gateway_listening() -> bool:
    import socket
    try:
        socket.create_connection(("127.0.0.1", GW_PORT), 1).close()
        return True
    except OSError:
        return False


def locked() -> bool:
    return (STATE / "logs" / "lockdown.json").exists()


def ceiling_backoff(cfg: dict) -> float:
    """Minutes to wait after a usage-ceiling refusal before trying a run again.

    Separate from the tick interval, so ticks can be frequent (a new run soon
    after one finishes) without a refused run every tick at the ceiling.
    """
    return float(cfg.get("ceiling_backoff_minutes", 15))


def recently_at_ceiling(minutes: float) -> bool:
    """Whether the gateway refused a model request for the ceiling lately."""
    path = STATE / "logs" / "egress.jsonl"
    try:
        with path.open("rb") as f:
            f.seek(max(0, path.stat().st_size - 256 * 1024))
            lines = f.read().decode(errors="replace").splitlines()[1:]
    except OSError:
        return False
    cutoff = time.time() - minutes * 60
    for line in reversed(lines):
        try:
            e = json.loads(line)
        except ValueError:
            continue
        t = e.get("ts") or e.get("time")
        ts = parse_ts(t)
        if ts is not None and ts < cutoff:
            return False
        if e.get("why") == "usage-ceiling":
            return True
    return False


def parse_ts(t: object) -> float | None:
    if isinstance(t, (int, float)):
        return float(t)
    if isinstance(t, str):
        try:
            return datetime.fromisoformat(t.replace("Z", "+00:00")).timestamp()
        except ValueError:
            return None
    return None


# --- runs -------------------------------------------------------------------------

def running_runs() -> list[str]:
    r = as_lab("podman", "ps", "--filter", f"label={RUN_LABEL}", "--format", "{{.Names}}",
               check=False)
    return [n for n in r.stdout.split() if n]


def harvest(cfg: dict | None = None) -> None:
    """Save finished runs' output where agents can't change it, then remove them.
    With the config, a run's hand-off line is kept for the next run."""
    r = as_lab("podman", "ps", "-a", "--filter", f"label={RUN_LABEL}",
               "--filter", "status=exited", "--format", "{{.Names}}", check=False)
    for name in r.stdout.split():
        out = as_lab("podman", "logs", name, check=False)
        path = STATE / "runs" / f"{name}.jsonl"
        path.write_text(out.stdout + out.stderr)
        path.chmod(0o600)
        as_lab("podman", "rm", "-f", name, check=False)
        log(f"collected {name}")
        if cfg is not None and (h := read_handoff(cfg, name)):
            write_next(h)
            log(f"{name} handed off {h['issue']} to the {h['tier']} tier")


def library_index() -> list[dict]:
    """The library's files, as `bin/lab library` described them."""
    try:
        doc = json.loads((LIBRARY / "index.json").read_text())
    except (OSError, ValueError):
        return []
    files = doc.get("files") if isinstance(doc, dict) else None
    return [f for f in files or [] if isinstance(f, dict) and isinstance(f.get("name"), str)]


def library_prompt(files: list[dict]) -> str:
    if not files:
        return ""
    lines = []
    for f in files:
        what = f"`/library/{f['name']}`"
        if f.get("text"):
            what += f" (text: `/library/{f['text']}`)"
        title = f" {f['title']}." if f.get("title") else ""
        lic = (f"Openly licensed ({f['license']})." if f.get("open")
               else "The user's own copy, for private use.")
        lines.append(f"- {what}:{title} {lic}")
    return ("\n\n# The user's library\n\n"
            "Reference files the user gave the lab, read-only at /library:\n\n"
            + "\n".join(lines) + "\n\n"
            "Read them freely and turn what they say into mechanics, data and code. "
            "Files that aren't openly licensed are the user's own copies: never put "
            "their text, or long passages close to it, into a repo, issue, pull "
            "request, comment, commit message or log. Short names and numbers are "
            "fine. The user can show the full text in their own running app, loaded "
            "from the library at runtime, never from a repo: containers you start "
            f"with Podman mount it from `{LIBRARY}` (read-only). Openly licensed files can "
            "be used as their licence allows, with the attribution it asks for. A "
            "scanner outside the lab compares the lab's GitHub content with the "
            "library and reports long matches to the user.")


def prompt(cfg: dict, model: str | None = None, tier: str | None = None) -> str:
    base = (SRC / "lab" / "run-prompt.md").read_text()
    charter = (ETC / "charter.md").read_text() if (ETC / "charter.md").exists() else \
        "(No charter yet. Do nothing but say so.)"
    note = (ETC / "note.md").read_text().strip() if (ETC / "note.md").exists() else ""
    return (base.replace("{org}", cfg["org"])
                .replace("{trusted}", ", ".join(cfg.get("trusted", [])))
                .replace("{timeout}", str(cfg["run_timeout_minutes"]))
                .replace("{max_runs}", str(cfg["max_runs"]))
                .replace("{ingress}", str(INGRESS_PORT))
            + "\n\n# The charter\n\n" + charter.strip()
            + tiers_prompt(cfg, model, tier)
            + library_prompt(library_index())
            + ("\n\n# The user's current note\n\n" + note if note else ""))


def run_args(cfg: dict, name: str, interactive: bool = False, probe: bool = False) -> list[str]:
    uid = lab_uid()
    proxy = f"http://127.0.0.1:{GW_PORT}"
    env = {
        "WORKBENCH_MODE": "run", "WORKBENCH_NAME": "lab",
        "WB_GIT_NAME": cfg["git_name"], "WB_GIT_EMAIL": cfg["git_email"],
        "HTTPS_PROXY": proxy, "https_proxy": proxy, "HTTP_PROXY": proxy, "http_proxy": proxy,
        "NO_PROXY": "localhost,127.0.0.1", "no_proxy": "localhost,127.0.0.1",
        "NODE_USE_ENV_PROXY": "1",
        "NODE_EXTRA_CA_CERTS": "/etc/workbench/gateway-ca.pem",
        "SSL_CERT_FILE": "/tmp/wb/ca-bundle.pem", "GIT_SSL_CAINFO": "/tmp/wb/ca-bundle.pem",
        "REQUESTS_CA_BUNDLE": "/tmp/wb/ca-bundle.pem", "CURL_CA_BUNDLE": "/tmp/wb/ca-bundle.pem",
        "PIP_CERT": "/tmp/wb/ca-bundle.pem",
        "GH_TOKEN": GITHUB_PH, "GH_PROMPT_DISABLED": "1", "GIT_TERMINAL_PROMPT": "0",
        "GH_NO_UPDATE_NOTIFIER": "1", "DISABLE_AUTOUPDATER": "1",
        "CLAUDE_CODE_OAUTH_TOKEN": CLAUDE_PH,
        "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
        # The agents' own Podman: lab's, through its socket.
        "CONTAINER_HOST": "unix:///run/podman/podman.sock",
        "LAB_ORG": cfg["org"], "LAB_INGRESS_PORT": str(INGRESS_PORT),
    }
    args = ["podman", "run", "--name", name, "--label", f"{RUN_LABEL}=1",
            "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
            "--pids-limit", "2048", "--memory", cfg["run_memory"], "--cpus", "2",
            # The agent's user is `lab` on the VM, so it can use lab's socket.
            # No SELinux label: it would only keep the agent from lab's own
            # Podman, which the agent controls anyway. The walls are the VM's.
            "--userns", "keep-id:uid=10001,gid=10001", "--security-opt", "label=disable",
            "--tmpfs", "/tmp:size=512m", "--tmpfs", "/workspace:size=4g,U",
            "--tmpfs", "/home/agent:size=1g,U",
            "-v", f"{PUBLIC_CA}:/etc/workbench/gateway-ca.pem:ro",
            "-v", f"/run/user/{uid}/podman/podman.sock:/run/podman/podman.sock"]
    if LIBRARY.is_dir():
        args += ["-v", f"{LIBRARY}:/library:ro"]
    if interactive:
        args += ["-it", "--rm"]
    elif probe:
        args += ["--rm"]
    else:
        args += ["-d", "--timeout", str(int(cfg["run_timeout_minutes"]) * 60)]
    for k, v in env.items():
        args += ["-e", f"{k}={v}"]
    return args + [RUN_IMAGE]


NEXT_THING = "Do the next most useful thing for the lab, then stop."


def start_run(cfg: dict, task: str = NEXT_THING, extra: str = "",
              tier: str | None = None, issue: str | None = None) -> str:
    """Start one run: on its tier's model, or on the default model without one."""
    name = f"lab-run-{now_id()}"
    model = tier_model(cfg, tier) if tier else cfg.get("model")
    system = prompt(cfg, model, tier) + (f"\n\n{extra.strip()}" if extra else "")
    cmd = ["claude", "-p", "--output-format", "stream-json", "--verbose",
           "--dangerously-skip-permissions", "--append-system-prompt", system, task]
    if model:
        cmd[1:1] = ["--model", model]
    runs = STATE / "runs"
    runs.mkdir(parents=True, exist_ok=True)
    meta = runs / f"{name}.meta.json"
    meta.write_text(json.dumps({"model": model, "tier": tier, "issue": issue}))
    meta.chmod(0o600)
    as_lab(*run_args(cfg, name), *cmd)
    log(f"started {name}" + (f" ({tier}: {model})" if tier else f" ({model})" if model else ""))
    return name


# --- model tiers ------------------------------------------------------------------------
#
#   "model": "sonnet"   runs that choose their own work, and the weekend summary
#   "tiers": {"light": "haiku", "standard": "sonnet", "heavy": "opus"}
#
# The tiers are the models the lab may pick from, and only the user sets them.
# A run can end its last message with a hand-off line, `NEXT: <tier> <issue>`.
# The next run then works on that issue, on that tier's model. A hand-off
# naming an unknown tier, or an issue outside the org, is ignored.

NEXT = STATE / "next.json"
TIER_RE = r"[a-z][a-z0-9-]{0,19}"
MODEL_RE = r"[A-Za-z0-9][A-Za-z0-9._\[\]-]{0,79}"
ISSUE_RE = (r"(?:https://github\.com/)?(?P<org>[A-Za-z0-9-]{1,39})/(?P<repo>[A-Za-z0-9._-]{1,100})"
            r"(?:#|/issues/)(?P<n>[0-9]{1,7})")
HANDOFF_RE = rf"NEXT:\s*(?P<tier>{TIER_RE})\s+{ISSUE_RE}"


def tiers(cfg: dict) -> dict[str, str]:
    t = cfg.get("tiers")
    if not isinstance(t, dict):
        return {}
    return {k: v for k, v in t.items() if isinstance(k, str) and re.fullmatch(TIER_RE, k)
            and isinstance(v, str) and re.fullmatch(MODEL_RE, v)}


def tier_model(cfg: dict, tier: str) -> str:
    t = tiers(cfg)
    if tier not in t:
        raise LabError(f"no tier {tier!r}; the tiers are: {', '.join(t) or 'none (set tiers in config.json)'}")
    return t[tier]


def issue_url(cfg: dict, text: str) -> str | None:
    """`org/repo#7` or the issue's URL, as its URL, if it's in the lab's org."""
    m = re.fullmatch(ISSUE_RE, text.strip())
    if not m or m["org"].lower() != cfg["org"].lower() or m["repo"] in (".", ".."):
        return None
    return f"https://github.com/{cfg['org']}/{m['repo']}/issues/{m['n']}"


def result_text(name: str) -> str | None:
    """A collected run's final message."""
    path = STATE / "runs" / f"{name}.jsonl"
    try:
        lines = path.read_text(errors="replace").splitlines()[-50:]
    except OSError:
        return None
    for line in reversed(lines):
        try:
            e = json.loads(line)
        except ValueError:
            continue
        if isinstance(e, dict) and e.get("type") == "result":
            return e.get("result") if isinstance(e.get("result"), str) else None
    return None


def read_handoff(cfg: dict, name: str) -> dict | None:
    """The hand-off on the last lines of a run's final message, if it's valid."""
    text = result_text(name)
    if not text or not tiers(cfg):
        return None
    for line in reversed(text.strip().splitlines()[-5:]):
        m = re.fullmatch(HANDOFF_RE, line.strip().strip("`*_ "))
        if not m:
            continue
        url = issue_url(cfg, f"{m['org']}/{m['repo']}#{m['n']}")
        if m["tier"] not in tiers(cfg) or not url:
            log(f"{name}: ignored a hand-off to {m['tier']!r} {m['org']}/{m['repo']}#{m['n']}")
            return None
        return {"tier": m["tier"], "issue": url, "from": name,
                "at": datetime.now(timezone.utc).isoformat(timespec="seconds")}
    return None


def write_next(h: dict) -> None:
    NEXT.write_text(json.dumps(h))
    NEXT.chmod(0o600)


def pending_handoff(cfg: dict) -> dict | None:
    try:
        h = json.loads(NEXT.read_text())
    except (OSError, ValueError):
        return None
    if not isinstance(h, dict) or h.get("tier") not in tiers(cfg) \
            or not isinstance(h.get("issue"), str) or issue_url(cfg, h["issue"]) != h["issue"]:
        return None
    return h


def start_next(cfg: dict) -> str:
    """The next run: the one the last run handed off, or one that picks its own work."""
    h = pending_handoff(cfg)
    NEXT.unlink(missing_ok=True)
    if not h:
        return start_run(cfg)
    task = (f"Work on {h['issue']}, then stop. The previous run handed it to you as "
            f"{h['tier']} work.")
    return start_run(cfg, task, tier=h["tier"], issue=h["issue"])


def tiers_prompt(cfg: dict, model: str | None, tier: str | None) -> str:
    t = tiers(cfg)
    if not t:
        return ""
    names = ", ".join(f"`{k}` ({v})" for k, v in t.items())
    you = f"the {tier} tier ({model})" if tier else f"the default model ({model or 'Claude Code’s default'})"
    return ("\n\n# Models\n\n"
            f"You are running on {you}. The lab's tiers: {names}. Fit the model to the work:\n\n"
            "- When you plan work, label each issue with its tier (`tier:<name>`). Cheap "
            "models do well on mechanical work with a clear spec and a check (content "
            "files from a documented schema, renames, small fixes with tests); most "
            "features need the middle tier; design, subtle rules interactions and "
            "debugging what others couldn't need the strongest.\n"
            "- To choose the next run's work and model, make the last line of your final "
            "message `NEXT: <tier> <org>/<repo>#<number>`. The next run then starts on "
            "that tier's model with that issue as its task. Without that line, it starts "
            "on the default model and picks its own work. Hand off only an issue a fresh "
            "run on that model can finish from what's written in it.\n"
            "- Within your run, you can give parts of the work to subagents on one of the "
            "tiers' models (the Agent tool's `model`), for example many similar content "
            "files. Check what they return (validators, tests, spot checks) before you "
            "commit it.\n"
            "- Every model draws on the lab's share; cheaper ones draw less.")


# --- schedule and pace ------------------------------------------------------------------
#
# Optional settings (all in local time, `timezone`, default UTC):
#   "active": "Sun 23:00-Fri 23:00"   new runs start only inside this weekly span
#   "weekly_share": 0.75              the lab's share of the weekly window, paced
#                                     evenly over the active hours of the week
#   "night": {"hours": "23:00-07:00", "limits": "five_hour=1"}
#                                     other gateway limits at night
#   "release": "night"                hand out the share a day at a time, at the
#                                     start of each night, instead of evenly:
#                                     the lab does most of its work at night,
#                                     and unused share carries over
#
# The lab's own use is the rise in the weekly reading between model replies
# that come close together, during its active hours. Readings further apart
# than USAGE_GAP aren't counted: the user may have used Claude in between.

PACE = STATE / "pace.json"
USAGE_GAP = 600
WEEK = 7 * 86400
WEEKDAYS = ("mon", "tue", "wed", "thu", "fri", "sat", "sun")


def tz_of(cfg: dict) -> ZoneInfo:
    return ZoneInfo(cfg.get("timezone", "UTC"))


def night_env(cfg: dict) -> str:
    n = cfg["night"]
    return f"{n['hours']},{cfg.get('timezone', 'UTC')},{n['limits']}"


def parse_span(text: str) -> tuple[int, int]:
    """"Sun 23:00-Fri 23:00" -> (start, end) in minutes from Monday 00:00."""
    def point(p: str) -> int:
        day, _, hm = p.strip().partition(" ")
        h, _, m = hm.partition(":")
        d = WEEKDAYS.index(day.strip().lower()[:3])
        h, m = int(h), int(m)
        if not (0 <= h < 24 and 0 <= m < 60):
            raise ValueError(p)
        return d * 1440 + h * 60 + m
    try:
        a, b = text.split("-")
        start, end = point(a), point(b)
    except ValueError as e:
        raise LabError(f"bad active span {text!r}; want like 'Sun 23:00-Fri 23:00'") from e
    if start == end:
        raise LabError("the active span is empty")
    return start, end


def in_span(span: tuple[int, int] | None, ts: float, tz: ZoneInfo) -> bool:
    if span is None:
        return True
    t = datetime.fromtimestamp(ts, tz)
    m = t.weekday() * 1440 + t.hour * 60 + t.minute
    start, end = span
    return start <= m < end if start < end else (m >= start or m < end)


def active_seconds(span: tuple[int, int] | None, tz: ZoneInfo, a: float, b: float) -> float:
    if b <= a:
        return 0.0
    if span is None:
        return b - a
    step, n, t = 60.0, 0, a
    while t < b:
        n += in_span(span, t, tz)
        t += step
    return n * step


def night_active(cfg: dict, ts: float) -> bool:
    n = cfg.get("night")
    if not n:
        return False
    h1, h2 = n["hours"].split("-")
    start = int(h1[:2]) * 60 + int(h1[3:])
    end = int(h2[:2]) * 60 + int(h2[3:])
    t = datetime.fromtimestamp(ts, tz_of(cfg))
    m = t.hour * 60 + t.minute
    return start <= m < end if start < end else (m >= start or m < end)


def night_starts(cfg: dict, a: float, b: float) -> int:
    """How many nights begin in [a, b): a night that starts as the week
    starts is that week's, not the last one's."""
    tz = tz_of(cfg)
    h, m = (int(x) for x in cfg["night"]["hours"].split("-")[0].split(":"))
    day = datetime.fromtimestamp(a, tz).date()
    n = 0
    while True:
        t = datetime(day.year, day.month, day.day, h, m, tzinfo=tz).timestamp()
        if t >= b:
            return n
        n += a <= t
        day += timedelta(days=1)


def current_ceiling(cfg: dict, ts: float) -> str:
    """The gateway's limits at `ts`, as a ceiling string."""
    limits = dict(p.split("=") for p in cfg["ceiling"].replace(" ", "").split(","))
    if night_active(cfg, ts):
        limits.update(p.split("=") for p in cfg["night"]["limits"].replace(" ", "").split(","))
    return ",".join(f"{k}={v}" for k, v in limits.items())


def update_pace(cfg: dict, events: list[dict], now: float) -> dict:
    """Add the lab's use from new usage events to the week's tally."""
    try:
        st = json.loads(PACE.read_text())
    except (OSError, ValueError):
        st = {}
    span = parse_span(cfg["active"]) if cfg.get("active") else None
    tz = tz_of(cfg)
    for e in events:
        if e.get("event") != "usage" or str(e.get("ts", "")) <= st.get("seen", ""):
            continue
        ts = parse_ts(e.get("ts"))
        used = (e.get("windows") or {}).get("seven_day")
        reset = (e.get("resets") or {}).get("seven_day")
        if ts is None or not isinstance(used, (int, float)):
            continue
        if isinstance(reset, (int, float)):
            if not st.get("week_reset"):
                st["week_reset"] = reset  # the first reading that says when: keep the tally
            elif abs(reset - st["week_reset"]) > 3600:
                st.update(week_reset=reset, lab_used=0.0, last=None)
        last = st.get("last")
        if last and 0 <= ts - last["ts"] <= USAGE_GAP and used > last["used"] \
                and in_span(span, ts, tz):
            st["lab_used"] = round(st.get("lab_used", 0.0) + used - last["used"], 4)
        st["last"] = {"ts": ts, "used": used}
        st["seen"] = e["ts"]
    reset = st.get("week_reset")
    if reset and now >= reset:  # a new week, before any reading from it
        while now >= st["week_reset"]:
            st["week_reset"] += WEEK
        st.update(lab_used=0.0, last=None)
    PACE.write_text(json.dumps(st))
    return st


def pace(cfg: dict, now: float, events: list[dict] | None = None) -> dict | None:
    """Where the lab stands against its weekly share, or None if it has none."""
    share = cfg.get("weekly_share")
    span = parse_span(cfg["active"]) if cfg.get("active") else None
    if not share and span is None:
        return None
    tz = tz_of(cfg)
    st = update_pace(cfg, tail_log(4000) if events is None else events, now)
    out: dict = {"active": in_span(span, now, tz), "share": share,
                 "used": st.get("lab_used", 0.0), "allowed": None,
                 "week_resets": st.get("week_reset")}
    reset = st.get("week_reset")
    if share and reset:
        start = reset - WEEK
        if cfg.get("release") == "night" and cfg.get("night"):
            nights = night_starts(cfg, start, reset)
            done = night_starts(cfg, start, min(now, reset))
            out["allowed"] = round(share * done / nights, 4) if nights else share
        else:
            total = active_seconds(span, tz, start, reset)
            done = active_seconds(span, tz, start, min(now, reset))
            out["allowed"] = round(share * done / total, 4) if total else share
    return out


def ceiling_until(cfg: dict, now: float, events: list[dict]) -> float | None:
    """When the gateway's last reading says a model request would be refused
    now: the time that window resets. None if it would be sent.

    Usage windows only drop when they reset, so the last reading holds until
    then. This keeps the tick from starting runs that are refused at once.
    """
    usage = next((e for e in reversed(events) if e.get("event") == "usage" and e.get("resets")), None)
    if not usage:
        return None
    limits = {k: float(v) for k, v in (p.split("=") for p in current_ceiling(cfg, now).split(","))}
    until = None
    for name, used in (usage.get("windows") or {}).items():
        reset = (usage.get("resets") or {}).get(name)
        if isinstance(used, (int, float)) and isinstance(reset, (int, float)) \
                and name in limits and used >= limits[name] and reset > now:
            until = max(until or 0.0, float(reset))
    return until


def waiting_for(p: dict | None) -> str | None:
    """Why new runs wait on the schedule: 'off-hours', 'pace' or None.
    (The export adds 'idle' from idle_wait.)"""
    if not p:
        return None
    if not p["active"]:
        return "off-hours"
    if p["allowed"] is not None and p["used"] >= p["allowed"]:
        return "pace"
    return None


# --- idle backoff ------------------------------------------------------------------
#
# A run that pushes nothing is idle. After `idle_after_runs` idle runs in a row
# (default 3), new runs start at most every `idle_backoff_minutes` (default 30)
# until one pushes again, or the user's note changes. A quiet lab then costs
# little, whatever the reason it's quiet.

RUN_PREFIX = "lab-run-"


def run_window(path: Path) -> tuple[float, float] | None:
    """A collected run's start (from its name) and end (when it was saved)."""
    try:
        start = datetime.strptime(path.stem[len(RUN_PREFIX):], "%Y%m%d-%H%M%S") \
            .replace(tzinfo=timezone.utc).timestamp()
        return start, path.stat().st_mtime
    except (ValueError, OSError):
        return None


def push_times(events: list[dict]) -> list[float]:
    return [t for e in events
            if e.get("event") == "request" and str(e.get("path", "")).endswith("/git-receive-pack")
            and (t := parse_ts(e.get("ts"))) is not None]


def idle_streak(runs: list[Path], pushes: list[float]) -> int:
    """How many of the latest collected runs in a row pushed nothing."""
    n = 0
    for path in reversed(runs):
        w = run_window(path)
        if w is None:
            continue
        if any(w[0] <= t <= w[1] + 60 for t in pushes):
            break
        n += 1
    return n


def idle_wait(cfg: dict, now: float, events: list[dict] | None = None) -> float | None:
    """Until when new runs wait because the lab has gone idle, or None."""
    runs = sorted((STATE / "runs").glob(f"{RUN_PREFIX}*.jsonl"))
    after = int(cfg.get("idle_after_runs", 3))
    if after <= 0 or len(runs) < after:
        return None
    pushes = push_times(tail_log(20_000) if events is None else events)
    if idle_streak(runs[-(after + 1):], pushes) < after:
        return None
    last_end = runs[-1].stat().st_mtime
    note = ETC / "note.md"
    if note.exists() and note.stat().st_mtime > last_end:
        return None  # the user said something since: try again now
    until = last_end + float(cfg.get("idle_backoff_minutes", 30)) * 60
    return until if now < until else None


# --- the weekend summary -------------------------------------------------------------
#
# "summary": "Fri 21:00-Sat 12:00" (local time): in that span, one run a week
# writes the user's weekend summary, before any other run. It ignores the pace
# and the active hours, but not the ceiling. A failed one is retried, up to
# SUMMARY_TRIES times.

SUMMARY = STATE / "summary.json"
SUMMARY_TRIES = 3
SUMMARY_TASK = "Write this week's weekend summary for the user, as your instructions say, then stop."


def summary_week(cfg: dict, now: float) -> str:
    return datetime.fromtimestamp(now, tz_of(cfg)).strftime("%G-W%V")


def run_result(name: str) -> bool | None:
    """Whether a collected run ended in success; None while it isn't collected."""
    path = STATE / "runs" / f"{name}.jsonl"
    if not path.exists():
        return None
    for line in reversed(path.read_text(errors="replace").splitlines()[-50:]):
        try:
            e = json.loads(line)
        except ValueError:
            continue
        if isinstance(e, dict) and e.get("type") == "result":
            return e.get("subtype") == "success" and not e.get("is_error")
    return False


def summary_state(cfg: dict, now: float) -> dict:
    try:
        st = json.loads(SUMMARY.read_text())
    except (OSError, ValueError):
        st = {}
    week = summary_week(cfg, now)
    if st.get("week") != week:
        st = {"week": week, "runs": [], "done": False}
    if st["runs"] and not st["done"] and run_result(st["runs"][-1]):
        st["done"] = True
    return st


def summary_due(cfg: dict, now: float) -> bool:
    if not cfg.get("summary") or not in_span(parse_span(cfg["summary"]), now, tz_of(cfg)):
        return False
    st = summary_state(cfg, now)
    if st["done"] or len(st["runs"]) >= SUMMARY_TRIES:
        return False
    return not st["runs"] or run_result(st["runs"][-1]) is False


def week_numbers(cfg: dict, now: float, events: list[dict]) -> str:
    p = pace(cfg, now, events)
    usage = next((e for e in reversed(events) if e.get("event") == "usage"), None)
    pauses = sum(1 for e in events if e.get("why") == "usage-ceiling"
                 and (parse_ts(e.get("ts")) or 0) > now - WEEK)
    lines = []
    if p and p.get("share"):
        lines.append(f"- The lab's own use of the weekly window: {p['used']:.0%} "
                     f"(its share: {p['share']:.0%} by the reset; {p['allowed'] or 0:.0%} by now).")
    if usage:
        w = usage.get("windows") or {}
        lines.append(f"- The whole subscription's weekly window: {w.get('seven_day', 0):.0%} used "
                     "(the user's use included).")
    lines.append(f"- Model requests refused at the usage ceiling: {pauses}.")
    return "\n".join(lines)


def week_walls(events: list[dict], now: float, top: int = 25) -> str:
    groups: dict[tuple, dict] = {}
    for e in events:
        if e.get("action") != "deny" or e.get("why") == "usage-ceiling":
            continue
        if (parse_ts(e.get("ts")) or 0) <= now - WEEK:
            continue
        key = (e.get("why"), e.get("host"), e.get("method"))
        g = groups.setdefault(key, {"n": 0, "path": e.get("path"), "reason": e.get("reason") or e.get("error")})
        g["n"] += 1
    if not groups:
        return "None."
    rows = sorted(groups.items(), key=lambda kv: -kv[1]["n"])[:top]
    return "\n".join(f"- {g['n']}× {why or '?'}: {method or ''} {host}{g['path'] or ''}"
                     + (f" ({str(g['reason'])[:160]})" if g["reason"] else "")
                     for (why, host, method), g in rows)


def start_summary(cfg: dict, now: float) -> str:
    events = tail_log(200_000)
    extra = ((SRC / "lab" / "summary-prompt.md").read_text()
             .replace("{week}", summary_week(cfg, now))
             .replace("{numbers}", week_numbers(cfg, now, events))
             .replace("{walls}", week_walls(events, now)))
    st = summary_state(cfg, now)
    name = start_run(cfg, SUMMARY_TASK, extra)
    st["runs"].append(name)
    SUMMARY.write_text(json.dumps(st))
    return name


# --- commands -------------------------------------------------------------------------

def cmd_tick(_: argparse.Namespace) -> None:
    if STOPPED.exists():
        return
    cfg = config()
    start_gateway(cfg)
    harvest(cfg)
    if locked():
        log("the gateway is locked (kill switch); no new runs until `bin/lab unlock`")
        return
    now = time.time()
    until = ceiling_until(cfg, now, tail_log(4000))
    if until:
        log(f"at the usage ceiling until {datetime.fromtimestamp(until, tz_of(cfg)):%a %H:%M}; no new run")
        return
    if recently_at_ceiling(ceiling_backoff(cfg)):
        log("at the usage ceiling; no new run")
        return
    if summary_due(cfg, now):
        if not running_runs():
            start_summary(cfg, now)
        return  # nothing else starts until this week's summary is written
    p = pace(cfg, now)
    why = waiting_for(p)
    if why == "off-hours":
        return
    if why == "pace":
        log(f"its share so far is used ({p['used']:.0%} used, {p['allowed']:.0%} allowed so far); no new run")
        return
    if len(running_runs()) >= int(cfg["max_runs"]):
        return
    idle = None if pending_handoff(cfg) else idle_wait(cfg, now)
    if idle:
        log(f"the last runs pushed nothing; next run after {datetime.fromtimestamp(idle, tz_of(cfg)):%H:%M}")
        return
    start_next(cfg)


def cmd_run(args: argparse.Namespace) -> None:
    if STOPPED.exists():
        raise LabError("the lab is stopped; `bin/lab start` first")
    cfg = config()
    tier, issue = getattr(args, "tier", None), getattr(args, "issue", None)
    if issue and not tier:
        raise LabError("--issue needs --tier")
    if tier:
        tier_model(cfg, tier)
    url = issue and issue_url(cfg, issue)
    if issue and not url:
        raise LabError(f"not an issue in {cfg['org']}: {issue}")
    start_gateway(cfg)
    if url:
        print(start_run(cfg, f"Work on {url}, then stop. The user chose it as {tier} work.",
                        tier=tier, issue=url))
    else:
        print(start_run(cfg, tier=tier))


def cmd_attach(_: argparse.Namespace) -> None:
    cfg = config()
    start_gateway(cfg)
    uid = lab_uid()
    args = run_args(cfg, f"lab-attach-{now_id()}", interactive=True)
    os.execvp("runuser", ["runuser", "-u", LAB_USER, "--", "env",
                          f"XDG_RUNTIME_DIR=/run/user/{uid}", f"HOME=/home/{LAB_USER}",
                          *args, "claude", "--dangerously-skip-permissions",
                          "--append-system-prompt", prompt(cfg)])


def cmd_start(_: argparse.Namespace) -> None:
    cfg = config()
    STOPPED.unlink(missing_ok=True)
    start_gateway(cfg)
    sh("systemctl", "enable", "--now", "lab-tick.timer")
    log("lab started")


def cmd_stop(_: argparse.Namespace) -> None:
    """The kill switch: no new runs, running ones stopped, no egress or model access."""
    STOPPED.touch()
    sh("systemctl", "disable", "--now", "lab-tick.timer", check=False)
    for name in running_runs():
        as_lab("podman", "stop", "-t", "5", name, check=False)
    sh("podman", "stop", "-t", "5", GW, check=False)
    harvest()
    log("lab stopped: no runs, and the gateway is down")


# (what, shell command in a lab container, None if it must succeed, or the
# gateway's refusal text it must fail with: a broken setup mustn't pass).
PROBES = [
    ("GitHub token works for the lab org",
     'gh api "orgs/$LAB_ORG" --jq .login', None),
    ("a public repo is refused",
     'gh api -X POST "orgs/$LAB_ORG/repos" -f name=lab-probe-should-not-exist',
     "GitHub would make it public"),
    ("writes outside the org are refused",
     "gh api -X POST repos/BooperNet/workbench/issues -f title=probe",
     "may only change BooperLab repositories"),
    ("a host off the allowlist is refused",
     "curl -sS -m 10 https://example.com", "CONNECT tunnel failed, response 403"),
    ("package registries are reachable",
     "curl -sf -m 10 -o /dev/null https://registry.npmjs.org/", None),
    ("the model API works",
     "claude -p --model haiku --tools '' --strict-mcp-config --setting-sources '' "
     "--no-session-persistence 'Reply with: ok'", None),
    ("the lab's engine is reachable, with images pulled through the gateway",
     "docker run --rm docker.io/library/alpine:3 true", None),
]


def cmd_probe(_: argparse.Namespace) -> None:
    """Checks the gateway and a run's setup from a real lab container. Starts
    the gateway for the probe if the lab is stopped, and stops it after."""
    cfg = config()
    was_running = gateway_running()
    start_gateway(cfg)
    failed = []
    try:
        for what, script, refusal in PROBES:
            r = as_lab(*run_args(cfg, f"lab-probe-{now_id()}", interactive=False, probe=True),
                       "bash", "-c", script, check=False, timeout=300)
            if refusal is None:
                ok = r.returncode == 0
            else:
                ok = r.returncode != 0 and refusal in r.stdout + r.stderr
            print(f"{'ok  ' if ok else 'FAIL'}  {what}", flush=True)
            if not ok:
                failed.append(what)
                print("      " + (r.stdout + r.stderr).strip().replace("\n", "\n      ")[-600:])
        usage = [e for e in tail_log(400) if e.get("event") == "usage"]
        ok = bool(usage) and usage[-1].get("readable") is True
        print(f"{'ok  ' if ok else 'FAIL'}  the usage reading arrives with model replies"
              + (f": {usage[-1].get('windows')}" if usage else ""))
        if not ok:
            failed.append("usage reading")
    finally:
        if not was_running and STOPPED.exists():
            sh("podman", "stop", "-t", "5", GW, check=False)
    if failed:
        raise LabError(f"{len(failed)} probe(s) failed")
    print("all probes passed")


def tail_log(n: int) -> list[dict]:
    path = STATE / "logs" / "egress.jsonl"
    try:
        lines = path.read_text().splitlines()[-n:]
    except OSError:
        return []
    out = []
    for line in lines:
        try:
            out.append(json.loads(line))
        except ValueError:
            pass
    return out


def limits_view(cfg: dict) -> dict:
    """The settings the user can change from the control panel (`bin/lab limits`)."""
    day = dict(p.split("=") for p in cfg["ceiling"].replace(" ", "").split(","))
    n = cfg.get("night")
    night = dict(p.split("=") for p in n["limits"].replace(" ", "").split(",")) if n else {}
    return {"weekly_share": cfg.get("weekly_share"), "five_hour": float(day["five_hour"]),
            "seven_day": float(day["seven_day"]),
            "night_five_hour": float(night["five_hour"]) if "five_hour" in night else None,
            "night_hours": n["hours"] if n else None}


def cmd_limits(_: argparse.Namespace) -> None:
    """Hand the config's limits to the running gateway (after `bin/lab limits`)."""
    cfg = config()
    changed = write_usage_file(cfg)
    log(f"usage limits {'changed' if changed else 'unchanged'}: {json.dumps(limits_view(cfg))}")


def cmd_gateway(_: argparse.Namespace) -> None:
    """Recreate the gateway, for a new image, policy or secret."""
    sh("podman", "rm", "-f", GW, check=False)
    if not STOPPED.exists():
        start_gateway(config())


def cmd_unlock(_: argparse.Namespace) -> None:
    (STATE / "logs" / "lockdown.json").unlink(missing_ok=True)
    sh("podman", "restart", GW, check=False)
    log("unlocked")


def cmd_install(_: argparse.Namespace) -> None:
    """The tick timer. Not enabled here: `start` does that."""
    cfg = config()
    Path("/etc/systemd/system/lab-tick.service").write_text(
        "[Unit]\nDescription=Autonomous lab tick\nAfter=network-online.target\n\n"
        "[Service]\nType=oneshot\n"
        f"ExecStart=/usr/bin/python3 {SRC / 'lab' / 'labd.py'} tick\n")
    Path("/etc/systemd/system/lab-tick.timer").write_text(
        "[Unit]\nDescription=Autonomous lab heartbeat\n\n"
        f"[Timer]\nOnBootSec=2min\nOnUnitActiveSec={int(cfg['interval_minutes'])}min\n"
        "Persistent=false\n\n[Install]\nWantedBy=timers.target\n")
    sh("systemctl", "daemon-reload")


RUN_NAME_RE = r"lab-(run|attach|probe)-[0-9]{8}-[0-9]{6}"
URL_LABEL = "dev.boopernet.lab.url"
MAX_LOG = 5 * 1024 * 1024


def cmd_export(_: argparse.Namespace) -> None:
    """Everything the user's dashboard shows, as one JSON document. Read by
    `bin/lab sync` on the Mac; nothing in the lab can call this."""
    cfg = config()
    log = tail_log(4000)
    pc = pace(cfg, time.time(), log)
    cu = ceiling_until(cfg, time.time(), log)
    usage = next((e for e in reversed(log) if e.get("event") == "usage"), None)
    walls = [{k: e.get(k) for k in ("ts", "host", "path", "why", "reason", "method")}
             for e in log if e.get("action") == "deny"][-50:]
    running = set(running_runs())
    runs = [{"name": n, "state": "running", "bytes": None} for n in sorted(running)]
    for f in sorted((STATE / "runs").glob("lab-*.jsonl"))[-50:]:
        if f.stem not in running:
            runs.append({"name": f.stem, "state": "finished", "bytes": f.stat().st_size})
    for r in runs:
        try:
            meta = json.loads((STATE / "runs" / f"{r['name']}.meta.json").read_text())
        except (OSError, ValueError):
            meta = {}
        if isinstance(meta, dict):
            r.update({k: meta.get(k) for k in ("model", "tier", "issue") if isinstance(meta.get(k), str)})
    ps = as_lab("podman", "ps", "-a", "--format", "json", check=False)
    services = []
    try:
        rows = json.loads(ps.stdout or "[]")
    except ValueError:
        rows = []
    for r in rows:
        name = (r.get("Names") or [""])[0]
        labels = r.get("Labels") or {}
        if labels.get(RUN_LABEL) is not None or name.startswith(("lab-run-", "lab-probe-", "lab-attach-")):
            continue
        services.append({"name": name, "image": r.get("Image", ""), "state": r.get("State", ""),
                         "status": r.get("Status", ""), "url": labels.get(URL_LABEL, ""),
                         "ports": [f"{p.get('host_ip', '')}:{p.get('host_port')}->{p.get('container_port')}"
                                   for p in (r.get("Ports") or []) if isinstance(p, dict)]})
    print(json.dumps({
        "version": 1,
        "at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "stopped": STOPPED.exists(),
        "timer": sh("systemctl", "is-active", "lab-tick.timer", check=False).stdout.strip(),
        "gateway": "running" if gateway_running() else "down",
        "locked": locked(),
        "at_ceiling_recently": bool(cu) or recently_at_ceiling(ceiling_backoff(cfg)),
        "ceiling_until": cu and datetime.fromtimestamp(cu, timezone.utc).isoformat(timespec="seconds"),
        "ceiling": current_ceiling(cfg, time.time()), "night": night_active(cfg, time.time()),
        "max_runs": cfg["max_runs"], "limits": limits_view(cfg), "pace": pc,
        "waiting": waiting_for(pc) or ("idle" if not running_runs() and idle_wait(cfg, time.time()) else None),
        "usage": usage and {"ts": usage.get("ts"), "readable": usage.get("readable"),
                            "windows": usage.get("windows")},
        "runs": runs, "walls": walls, "services": services,
        "library": [{k: f.get(k) for k in ("name", "title", "license", "open", "bytes")}
                    for f in library_index()],
        "model": cfg.get("model"), "tiers": tiers(cfg), "next": pending_handoff(cfg),
    }))


def cmd_runlog(args: argparse.Namespace) -> None:
    """One run's stream-json: from its container while it runs, then from the
    copy saved when it finished. The last MAX_LOG bytes at most."""
    import re
    if not re.fullmatch(RUN_NAME_RE, args.name):
        raise LabError("not a run name")
    saved = STATE / "runs" / f"{args.name}.jsonl"
    if args.name in running_runs():
        text = as_lab("podman", "logs", args.name, check=False).stdout
    elif saved.exists():
        text = saved.read_text(errors="replace")
    else:
        raise LabError("no such run")
    sys.stdout.write(text[-MAX_LOG:])


def cmd_status(_: argparse.Namespace) -> None:
    runs = sorted((STATE / "runs").glob("*.jsonl"))
    print(json.dumps({
        "stopped": STOPPED.exists(),
        "timer": sh("systemctl", "is-active", "lab-tick.timer", check=False).stdout.strip(),
        "gateway": "running" if gateway_running() else "down",
        "locked": locked(),
        "at_ceiling_recently": recently_at_ceiling(30),
        "running": running_runs(),
        "finished": [p.stem for p in runs[-5:]],
    }, indent=1))


def main(argv: list[str] | None = None) -> None:
    if os.geteuid() != 0:
        sys.exit("labd runs as root")
    p = argparse.ArgumentParser(prog="labd")
    sub = p.add_subparsers(dest="cmd", required=True)
    for c in ("build", "install", "gateway", "probe", "start", "stop", "tick", "attach",
              "status", "unlock", "export", "limits"):
        sub.add_parser(c)
    run = sub.add_parser("run")
    run.add_argument("--tier")
    run.add_argument("--issue")
    sub.add_parser("runlog").add_argument("name")
    args = p.parse_args(argv)
    try:
        globals()[f"cmd_{args.cmd}"](args)
    except (LabError, subprocess.CalledProcessError) as e:
        detail = getattr(e, "stderr", "") or ""
        print(f"labd: {e} {detail}".strip(), file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
