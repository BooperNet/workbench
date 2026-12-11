"""Which GitHub writes a lab agent may NOT make (autonomous lab plan).

The opposite of github_guard.py. In the autonomous lab, agents own their
process: they create repos, push to any branch, merge and change settings.
So this is a short denylist instead of an allowlist. It refuses only what
would take the lab's work outside its walls:

- anything that makes a repo public, or creates one that is. GitHub's API
  makes a new org repo public unless the request says otherwise, and a free
  org can't forbid public repos, so this guard is that rule;
- forks and transfers, which move a repo out of the org or make a public one;
- people and keys from outside: collaborators, invitations, deploy keys;
- channels out of GitHub, or into public view: webhooks, Pages, advisories;
- secrets for Actions and Codespaces (the lab holds no credentials);
- writes outside the lab org. GitHub's own permissions refuse those too.

It keeps github_guard's strict parsing: a body it can't read, a compressed
body, method override headers or an encoded path are refused, so GitHub never
reads a request differently from this check. Reads are allowed anywhere, so
agents can fetch public code and packages.

The gateway turns this guard on with the lab org when it starts
(WB_LAB_ORG). Nothing in the policy can change it.
"""

from __future__ import annotations

import json
import re
from typing import Any, Mapping

from github_guard import (MAX_GRAPHQL_BODY, Refused, _json, _require_plain, _tokens,
                          mutation_fields)

# Visibility values other than PRIVATE. Refused in any mutation, as a value in
# the query or variables, so a mutation GitHub adds later can't use them.
NOT_PRIVATE = {"PUBLIC", "INTERNAL"}

# Refused in GraphQL. Repos are created through REST, where the body can be
# checked: createRepository has no default visibility that's safe to assume.
GRAPHQL_REFUSED = {
    "createRepository": "create repositories with REST (POST /orgs/{org}/repos) "
                        "and \"private\": true",
    "cloneTemplateRepository": "use REST (POST /repos/{owner}/{template}/generate) "
                               "with \"private\": true",
    "forkRepository": "forks are not allowed in the lab",
    "transferRepository": "repositories can't leave the lab org",
    "createDeployKey": "deploy keys are not allowed in the lab",
    "addCollaborator": "only lab members may have access",
    "inviteCollaborator": "only lab members may have access",
}
# Refused when they set "public" anywhere (a public project is visible to all).
GRAPHQL_NO_PUBLIC = {"updateProjectV2", "createProjectV2", "copyProjectV2"}

_SEG = r"[a-z0-9._-]+"

# (method or "*", path regex after /repos/{org}/{repo} or /orgs/{org}, why)
_REPO_REFUSED = [
    ("POST", r"/forks", "forks are not allowed in the lab"),
    ("POST", r"/transfer", "repositories can't leave the lab org"),
    ("*", r"/collaborators(/.*)?", "only lab members may have access"),
    ("*", r"/invitations(/.*)?", "only lab members may have access"),
    ("*", r"/keys(/.*)?", "deploy keys are not allowed in the lab"),
    ("*", r"/hooks(/.*)?", "webhooks would send data out of the lab"),
    ("*", r"/pages(/.*)?", "GitHub Pages sites are public"),
    ("*", r"/security-advisories(/.*)?", "advisories can be published"),
    ("*", r"/(actions|dependabot|codespaces)/secrets(/.*)?", "the lab holds no secrets"),
    ("*", r"/codespaces(/.*)?", "Codespaces are off in the lab"),
    ("*", r"/actions/runners(/.*)?", "runners are set up by the Mac side"),
]
_ORG_REFUSED = [
    ("*", r"/(members|memberships|invitations|outside_collaborators|teams)(/.*)?",
     "only the user manages who is in the lab"),
    ("*", r"/hooks(/.*)?", "webhooks would send data out of the lab"),
    ("*", r"/(actions|dependabot|codespaces)/secrets(/.*)?", "the lab holds no secrets"),
    ("*", r"/codespaces(/.*)?", "Codespaces are off in the lab"),
    ("*", r"/actions/runners(/.*)?", "runners are set up by the Mac side"),
    ("PATCH", r"", "org settings are the user's"),
]


def check(method: str, host: str, target: str, headers: Mapping[str, str],
          body: bytes | None, org: str) -> str | None:
    """The reason to refuse a request to a GitHub host, or None to allow it."""
    try:
        _check(method.upper(), host, target, headers, body, org.lower(), org)
    except Refused as e:
        return str(e)
    except RecursionError:
        return "the request is nested too deeply to check"
    return None


def _check(method: str, host: str, target: str, headers: Mapping[str, str],
           body: bytes | None, org: str, shown: str) -> None:
    path, has_query, _ = target.partition("?")
    if any(h in headers for h in ("x-http-method-override", "x-http-method", "x-method-override")):
        raise Refused("method override headers are not allowed")
    if host == "api.github.com" and path == "/graphql" and method == "POST":
        if has_query:
            raise Refused("GraphQL requests can't have a query string")
        _check_graphql(headers, body)
        return
    if method in ("GET", "HEAD"):
        if host == "api.github.com" and has_query and "graphql" in path.lower():
            raise Refused("send GraphQL requests as a POST with a JSON body")
        return
    # Writes: one spelling of each path, so the checks below see what GitHub does.
    if re.search(r"%|//|\\|/\.\.?(/|$)|[^\x21-\x7e]", path):
        raise Refused("GitHub write paths can't contain escapes, empty or dot segments")
    p = path.lower().rstrip("/") or "/"

    if host == "github.com":
        m = re.fullmatch(rf"/({_SEG})/({_SEG})/(git-upload-pack|git-receive-pack|info/lfs/.+)", p)
        if m and m.group(3) == "git-upload-pack":
            return  # a fetch, from anywhere
        if m and m.group(1) == org:
            return  # push or LFS, to any branch of a lab repo
        raise Refused(f"on github.com, agents may only fetch, and push to {shown} repos")

    if host == "uploads.github.com":
        if re.fullmatch(rf"/repos/{re.escape(org)}/{_SEG}/releases/[0-9]+/assets", p):
            return
        raise Refused(f"uploads are only allowed to {shown} releases")

    if host != "api.github.com":
        raise Refused(f"writes to {host} are not allowed")

    if p.startswith("/repositories/"):
        raise Refused("use /repos/{owner}/{name} paths for writes")
    if p == "/markdown":
        return  # renders text, changes nothing
    if p == f"/orgs/{org}/repos" and method == "POST":
        _require_private(headers, body, "creating a repository")
        return
    m = re.fullmatch(rf"/repos/({_SEG})/({_SEG})(/.*)?", p)
    if m:
        owner, rest = m.group(1), m.group(3) or ""
        if rest == "/generate" and method == "POST":
            # The template may be anywhere; the new repo must be private and the lab's.
            doc = _require_private(headers, body, "generating a repository")
            if str(doc.get("owner", "")).lower() != org:
                raise Refused(f"new repositories must belong to {shown}")
            return
        if owner != org:
            raise Refused(f"agents may only change {shown} repositories")
        _refuse_listed(_REPO_REFUSED, method, rest)
        if rest == "" and method == "PATCH":
            _require_not_public(headers, body)
        return
    m = re.fullmatch(rf"/orgs/({_SEG})(/.*)?", p)
    if m:
        if m.group(1) != org:
            raise Refused(f"agents may only change the {shown} org")
        _refuse_listed(_ORG_REFUSED, method, m.group(2) or "")
        return
    raise Refused(f"{method} {path} is outside the {shown} org")


def _refuse_listed(rules: list[tuple[str, str, str]], method: str, rest: str) -> None:
    for m, pattern, why in rules:
        if (m == "*" or m == method) and re.fullmatch(pattern, rest):
            raise Refused(why)


def _body(headers: Mapping[str, str], body: bytes | None) -> dict[str, Any]:
    doc = _json(_require_plain(headers, body), "GitHub")
    if not isinstance(doc, dict):
        raise Refused("the request body must be a JSON object")
    return doc


def _require_private(headers: Mapping[str, str], body: bytes | None, what: str) -> dict[str, Any]:
    doc = _body(headers, body)
    vis, private = doc.get("visibility"), doc.get("private")
    if "visibility" in doc and vis != "private":
        raise Refused(f"{what}: lab repositories must be private (\"visibility\": \"private\")")
    if "private" in doc and private is not True:
        raise Refused(f"{what}: lab repositories must be private (\"private\": true)")
    if vis != "private" and private is not True:
        # GitHub's default for org repos is public.
        raise Refused(f"{what}: say \"private\": true; GitHub would make it public")
    return doc


def _require_not_public(headers: Mapping[str, str], body: bytes | None) -> None:
    doc = _body(headers, body)
    if "visibility" in doc and doc["visibility"] != "private":
        raise Refused("lab repositories must stay private")
    if "private" in doc and doc["private"] is not True:
        raise Refused("lab repositories must stay private")


def _check_graphql(headers: Mapping[str, str], body: bytes | None) -> None:
    body = _require_plain(headers, body)
    if len(body) > MAX_GRAPHQL_BODY:
        raise Refused("the GraphQL request is too large to check")
    if not re.fullmatch(r"application/json(\s*;\s*charset=\"?utf-8\"?)?",
                        headers.get("content-type", "").strip().lower()):
        raise Refused("GraphQL requests need the header Content-Type: application/json")
    doc = _json(body, "GraphQL")
    if not isinstance(doc, dict) or not isinstance(doc.get("query"), str):
        raise Refused("the GraphQL request needs one query")
    if set(doc) - {"query", "variables", "operationName"}:
        raise Refused("GraphQL requests may only have query, variables and operationName")
    fields = mutation_fields(doc["query"])
    for name in fields:
        if name in GRAPHQL_REFUSED:
            raise Refused(f"the GraphQL mutation {name} is not allowed in the lab: "
                          f"{GRAPHQL_REFUSED[name]}")
    if GRAPHQL_NO_PUBLIC.intersection(fields) and _mentions_public(doc):
        raise Refused("projects can't be made public in the lab")
    if fields and _sets_visibility(doc):
        raise Refused("lab repositories and projects must stay private "
                      "(a mutation used the visibility PUBLIC or INTERNAL)")


def _mentions_public(doc: dict[str, Any]) -> bool:
    """Whether "public" appears as a name in the query or a key in variables.
    Coarse on purpose: a false refusal is better than a public project."""
    if re.search(r"(?<![_0-9A-Za-z])public(?![_0-9A-Za-z])", doc["query"]):
        return True
    return '"public"' in json.dumps(doc.get("variables"))


def _sets_visibility(doc: dict[str, Any]) -> bool:
    """A PUBLIC or INTERNAL enum value in the query, or as a variable value."""
    if any(kind == "name" and text in NOT_PRIVATE for kind, text in _tokens(doc["query"])):
        return True

    def values(v: Any) -> Any:
        if isinstance(v, dict):
            for x in v.values():
                yield from values(x)
        elif isinstance(v, list):
            for x in v:
                yield from values(x)
        else:
            yield v
    return any(isinstance(v, str) and v.upper() in NOT_PRIVATE
               for v in values(doc.get("variables")))
