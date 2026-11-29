# workbench

Isolated containers where Claude Code agents work on repositories with as much
autonomy as is safe. This repo implements Phases 1 and 2 of the
[plan](https://github.com/BooperNet/docs/blob/main/agent-session-platform-plan.md):
a parameterised workbench, headless runs started from GitHub issues, and a
per-workbench **egress gateway** with a default-deny allowlist and credential
injection (Phases 1-2), driven by the `wb` CLI and by the phone-first
**control plane** in [`control/`](control/README.md) (Phase 3), which runs
`wb` behind Cloudflare Access at `workbench.boopernet.dev`.

```text
              wb-<name>  (internal network: no route out, no external DNS)
┌──────────────────────────────────────┐
│ wb-<name>-run-<id> / wb-<name>-rc    │      wb-<name>-egress
│  HTTPS_PROXY=http://gateway:8080     │──▶ wb-<name>-gw ───────────▶ allowed hosts
│  GH_TOKEN=wb-placeholder-github      │    mitmproxy + gateway.py
│  trusts the gateway's CA             │    - allowlist (live reload)
└──────────────────────────────────────┘    - TLS passthrough, except bound hosts
                                             - placeholder → real token on GitHub
                                             - deny rules, egress.jsonl
```

- The workbench can do anything inside its container. Its only way out is the
  gateway; ignoring the proxy settings gets nowhere (`wb test` checks direct
  IP, DNS, UDP and SSH leaks).
- The gateway decrypts only hosts bound to a credential. There it swaps the
  credential's placeholder in its header (`Authorization` by default) for the
  real value. GitHub credentials only work for the workbench's repositories,
  and the gateway refuses merges, settings, secrets,
  workflow runs, deployments, `DELETE`s and pushes to `main`/`master`
  (`GITHUB_DENY` in `bin/wb`). Everything else, including Anthropic traffic,
  is passed through untouched.
- GitHub credentials are either **GitHub App** installation tokens minted by
  the gateway or a fine-grained PAT (fallback). Permissions are set per repo;
  the gateway mints one token per distinct permission set and picks it by
  the repo a request targets (REST and git paths; for GraphQL, owner/name
  variables, `repository(...)` literals, or node IDs it resolves). The
  workbench never holds a real token.
- Other **credentials** are stored once (`wb cred`, values as Podman secrets
  `wb_cred_<name>`) and attached per workbench as environment variables:
  *injected* ones hold a placeholder the gateway swaps on their hosts only;
  *exposed* ones hold the real value (for clients the gateway can't inject
  into). **Network rules** live in `rules.json`: base hosts for every
  workbench, and a library workbenches opt into.
- Each workbench has its own networks, gateway, CA, volumes and allowlist.
  Host state (policy, CA key, logs, run records) is in
  `~/.local/share/boopernet-workbench` (`WB_HOME`), mode 0700; only the gateway
  mounts it.

## Setup

```sh
bin/wb build                 # workbench + gateway images
bin/wb build --no-prune      # keep the old untagged images
bin/wb init                  # writes $WB_HOME/config.json, lists missing secrets
```

`bin/wb build` then removes the old, now-untagged images it left behind:
`podman image prune -f --filter label=dev.boopernet.workbench.image`. Only
images carrying that label (set in the three Containerfiles) and no tag are
touched; tagged images, images in use, and other stacks' images are not. Pass
`--no-prune` to skip it. Images built before the labels existed don't match;
clean those up by hand.

**Claude token** (non-interactive runs). `claude setup-token` creates a
long-lived token that can only make model requests. It is given to run
containers as `CLAUDE_CODE_OAUTH_TOKEN`; treat it as readable by the agent.

```sh
claude setup-token           # on the Mac, interactive
bin/wb secret claude         # paste it, Ctrl-D (stored as Podman secret wb_claude_token)
```

**GitHub App** (recommended). Create it under the org: *Settings → Developer
settings → GitHub Apps → New GitHub App*.

- Webhook: off. Where can it be installed: only this account.
- Repository permissions: Contents **read & write**, Pull requests **read &
  write**, Issues **read & write**, Actions read, Checks read, Metadata read.
  Nothing else (no Workflows, Administration, Secrets, Environments).
- Install it on **selected repositories** only (start with a test repo).
- Generate a private key, then `bin/wb secret github-app-key < key.pem` and
  delete the file (keep the original in Proton Pass).
- In `$WB_HOME/config.json` set `github.auth` to `"app"`, `app_id` (App
  settings page), `installation_id` (the number at the end of the
  installation's settings URL), and the commit identity:
  `git_name` = `<slug>[bot]`, `git_email` =
  `<id>+<slug>[bot]@users.noreply.github.com`, where
  `<id>` is `gh api '/users/<slug>[bot]' --jq .id`.

The App's tokens only cover what the installation allows, and the gateway
narrows each workbench's token to that workbench's repos. Workflow files can't
be pushed (no Workflows permission).

**PAT fallback.** A fine-grained PAT limited to test repos:
`bin/wb secret github-pat`, then `"auth": "pat"`. The gateway still applies
repo scoping and deny rules, but the PAT's own scope is shared by every
workbench that uses it.

**Repository rules.** Protect `main` on every repo a workbench gets: require a
PR, an approval from you, and passing checks, with no bypass. The gateway's
rules are a second line, not the only one. Keep repos whose PR workflows get
secrets (for example `infra`) out of workbenches for now.

## Use

```sh
bin/wb create demo --repo BooperNet/sandbox          # mode run, github from config
bin/wb test demo                                      # leak and policy checks
bin/wb run demo --issue '#3'                          # follow live; Ctrl-C detaches
bin/wb runs demo                                      # outcome per run
bin/wb resume demo <run-id> "Use the staging bucket." # answer a BLOCKED run
```

A run clones the workbench's repos into a fresh container, reads the issue,
and runs `claude -p --output-format stream-json --dangerously-skip-permissions`
with the [run prompt](image/scripts/run-system-prompt.md). The agent ends with
`PR: <url>`, `BLOCKED: <need>` or `FAILED: <why>`; `wb` records that, the
session id and the token usage in `runs/<id>/run.json`, next to the full
`stream.jsonl`.

| Task | Command |
| --- | --- |
| Allow / remove a host (live, ~1 s) | `bin/wb allow demo pypi.example.org` / `bin/wb disallow demo …` |
| Measure what a workload needs | `bin/wb create x --log-only …`, run it, `bin/wb egress x --summary`, then `bin/wb policy x enforce` |
| Egress log | `bin/wb egress demo [--denied] [-n 100]` |
| Effective policy | `bin/wb show demo` |
| After `bin/wb build` | `bin/wb recreate demo` |
| Stop / start / remove | `bin/wb stop demo`, `bin/wb start demo`, `bin/wb destroy demo [--keep-logs]` |
| Per-repo permissions, hosts, credentials | `bin/wb create x --spec spec.json` / `bin/wb set x --spec -` ([`WorkbenchSpec`](control/src/shared/types.ts); live, the gateway restarts only when its mounted secrets change) |
| Store a credential | `bin/wb cred add sentry --meta '{"envVar":"SENTRY_AUTH_TOKEN","hosts":["sentry.io"]}'` (value on stdin); `cred rotate`, `cred edit`, `cred rm`, `cred ls` |
| Re-push policies (after `rules.json` changes) | `bin/wb apply [names…]` |
| Stop one run | `bin/wb stop demo --run <id>` |

**Interactive workbench** (Remote Control behind the gateway):

```sh
bin/wb create pair --repo BooperNet/sandbox --mode rc
podman exec -it -w /workspace/sandbox wb-pair-rc claude   # /login, trust folder, /exit
podman exec -it wb-pair-rc tmux attach -t rc              # answer the RC prompt; Ctrl-b d
```

Gateways and rc containers have `restart: unless-stopped`, so
`podman-restart.service` brings them back after a VM restart.

## Remote Control trial

`compose.yaml` is the Phase 0 trial: one container named `workbench` with
**no gateway** (direct outbound access). It uses the same image (`image/`)
with `WORKBENCH_MODE=rc`. See git history for its setup notes; new interactive
work should use `bin/wb create --mode rc` instead.

## Tests

```sh
make test     # gateway addon + wb CLI, both inside the gateway image
bin/wb test <name>   # live leak/policy checks against a running workbench
```

## Known limits

- **Injection stops theft, not misuse.** Within its repos the agent can do
  whatever the token allows and the deny rules don't block. GraphQL is only
  filtered by mutation name.
- Request bodies over 20 MB are streamed and can't be inspected, so body rules
  fail closed: a git push larger than 20 MB is refused.
- The allowlist filters by domain (CONNECT target). Domain fronting through an
  allowed CDN host isn't prevented.
- Only HTTPS on 443 and HTTP on 80. No SSH, so use HTTPS remotes.
- `api.anthropic.com` and `claude.ai` are always reachable; an agent could
  send data to another Claude account. Accepted for now.
- The egress log grows without rotation (Phase 7).
- The Podman machine has 2 GiB. A run container is capped at 1 GiB and an rc
  container at 1.5 GiB; more than one or two concurrent workbenches needs more
  RAM.
- Policy is pushed into the gateway with `podman exec` because the Podman
  machine's virtiofs serves stale file content to long-running processes for
  a few seconds. The control plane will do the same through the Podman API.
