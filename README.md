# workbench

Isolated containers where Claude Code agents work on repositories with as much
autonomy as is safe. This repo implements Phases 1 and 2 of the
[plan](https://github.com/BooperNet/docs/blob/main/agent-session-platform-plan.md):
a parameterised workbench, headless runs started from GitHub issues, and a
per-workbench **egress gateway** with a default-deny allowlist and credential
injection (Phases 1-2), driven by the `wb` CLI and by the phone-first
**control plane** in [`control/`](control/README.md) (Phase 3), which runs
`wb` behind Cloudflare Access at `workbench.boopernet.dev`. Agents ask for
missing access, and their runs resume after your decision (Phase 4). Plans
run approved issues in order, within your Claude usage limits (Phase 5). A
read-only **planner** agent turns a brief into a proposal you review and accept
(see [Planner role](#use)).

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
  real value. GitHub credentials only work for the workbench's repositories.
  On headless workbenches it also adds the Claude token to requests to
  `api.anthropic.com` (see [Claude token](#setup)). Everything else is passed
  through untouched, including Claude traffic from interactive workbenches,
  unless you attach a credential for that host.
- **GitHub writes are an allowlist**
  ([`github_guard.py`](gateway/github_guard.py)): pushes to `wb/*` branches
  (no deletes), and creating, editing and commenting on PRs and issues,
  including labels, assignees, sub-issues and "blocked by" links. Everything
  else is refused, including other branches, tags, merges, "Update branch",
  reviews, review requests, comment edits, releases and Git LFS uploads. So is
  any write the gateway can't fully read. GraphQL must be a `POST` with
  `Content-Type: application/json`, at most 256 KiB, without block strings
  (`"""`): put text in variables, as `gh` does. From a branch with another
  name, use `git push origin HEAD:wb/<name>`. The allowlist is part of the
  gateway image, so it applies whatever the policy says, also in log-only
  mode, but **only after `wb build` and `wb recreate <name>`**. It covers
  GitHub hosts bound to a credential. Without one, the traffic isn't decrypted.
  `GITHUB_DENY` in `bin/wb` still applies on top, and also blocks reads of
  some settings.
- **Leak check** ([`leak_check.py`](gateway/leak_check.py)). Requests to the
  decrypted GitHub hosts are blocked if their URL, headers (except
  `Authorization`) or text seem to contain a Claude, GitHub, Slack or npm
  credential, or a private key. JSON is also checked decoded, and REST writes
  with a body must be valid JSON, uncompressed. The value is never logged. This
  mainly catches accidents: it **can't see files or commit messages in a
  push**, secrets that are split or encoded, or other hosts.
- **Kill switch.** Within an hour, 3 requests blocked by the leak check, or 20
  other refused GitHub requests, lock the workbench. Blocked hosts don't count.
  The gateway refuses everything and restarts to cut open connections. The lock
  is a file (`logs/lockdown.json`) that workbenches can't reach, so it survives
  restarts. The control plane stops the containers, notifies you and shows a
  warning. Nothing can start until you unlock it on the Mac; the control panel
  can't. Counts start again when the gateway restarts. To unlock:

  ```sh
  bin/wb egress <name> --denied   # what happened
  bin/wb unlock <name>            # shows the reason; the workbench stays stopped
  bin/wb start <name>
  ```

  If the leak check blocked a real credential, rotate it: it may also have been
  sent somewhere the check can't see.
- **System calls.** Every container gets `wb`'s own seccomp profile (written to
  `seccomp.json` in `WB_HOME`): Podman's default without the rules that need
  capabilities, minus `SECCOMP_DENY`. That blocks creating namespaces and
  mounting (`unshare`, `setns`, `mount` and the newer mount calls), tracing
  other processes (`ptrace`, `process_vm_*`), and the kernel keyring and log.
  Podman's default allows all of these, and container escapes usually start
  there. `clone` works without namespace flags only, and `clone3` answers
  "not implemented", so programs fall back to `clone`. Tools that need user
  namespaces, such as browser sandboxes or `bwrap`, don't work in workbenches.
- **Outside content.** Once a repo is public, anyone can open issues and PRs
  and comment.
  - A run started on an issue only works if a **trusted author** opened it, and
    only their comments go into the prompt. The control panel only shows and
    uses their issues. Scheduled runs use the version you approved, and never
    read comments.
  - Trusted authors are the App's bot (`github.git_name`) and the logins in
    `github.trusted_authors` in `config.json`. **Add your own GitHub login**,
    or runs on issues you opened will be refused. The control plane also trusts
    `GITHUB_ALLOWED_LOGIN`. Restart it after changing the list.
  - The control panel hides PRs from forks, and won't approve, merge or send
    them back. Dependabot's PRs come from the repo itself, so they're shown.
  - Agents can still find outside text on GitHub themselves. Their prompt says
    to treat it as information, but that can't be enforced, so limit who can
    post in public repos.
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
- **Agent requests.** An agent that is missing access asks for it with MCP
  tools (`request_egress`, `request_secret`, `request_repo`,
  `request_variable`, `ask_user`, plus `list_credentials`, `check_requests`, `report_status` and `propose_plan`).
  The gateway itself answers them at
  `http://workbench.internal/mcp` ([`agent_api.py`](gateway/agent_api.py)) and
  records them in `logs/requests.jsonl`. Nothing is forwarded, so a workbench
  has no path to the control plane and needs no token: its gateway identifies
  it. Requests are validated and capped (10 pending, 50 a day).
- **Plan proposals.** A planner agent hands back a structured proposal with
  `propose_plan`: issues (key, priority, acyclic `dependsOn`), the
  workbench setup (grants, hosts, existing credentials, plain variables; never
  log-only mode, which only the user can turn on) and
  `needs` that don't exist yet (new credentials, hosts, manual steps). It is
  validated (unknown keys, cycles, unknown credential names and anything that
  looks like a token are rejected; 40 issues, 100 KB, 20 a day) and stored in
  `logs/proposals.jsonl`; calling it again for the same run replaces the
  proposal and raises its revision. It is only data: nothing is granted until
  you accept it, and setup is never read from issue text. `wb proposals <name>`
  lists them. The planner workbench is read-only (see the planner role below),
  and `wb test` tries a write from it, which must be refused.
- **Agents know which credentials exist.** `list_credentials` shows every
  stored credential's name, description, scope, hosts and delivery, and whether
  it is attached and under which variable, so agents can ask for the right one
  by its exact name. It never shows values. Every workbench sees the whole
  list, so don't put anything sensitive in those fields.
- **Plain variables** are non-secret `NAME=value` pairs, set in a workbench's
  setup (`variables` in its spec) or approved through `request_variable`. You
  always give the value; the agent can only suggest one, and can use yours
  straight away through `check_requests`. The variable itself is set from the
  next round. Agents can read them, so never use them for secrets. Names that
  change how programs start, load code or find servers are refused
  (`VAR_RESERVED` and `VAR_PREFIXES` in `bin/wb`), because an approval can
  outlive the run that asked.
- **Questions** (`ask_user`) come with 2 to 6 ready-made answers. You pick one
  or write your own. An answer never gives access to anything. A run may ask
  after it has opened a PR and may open several PRs; only `DONE:` finishes it
  (see the [run check](control/README.md#run-end-to-end-check)).
- **Approved requests are additions** on top of the setup. An approval can only
  be what was asked or narrower, and always has an expiry: the end of the run,
  1h, 24h, 7d or never. Changing the setup doesn't change them. Run-only
  access applies only while that run is the workbench's current one. The
  gateway enforces times itself, even if the control plane is down: its policy
  carries the one that replaces it (`until`/`after`).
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

**Once workbench is released through
[BooperNet/deploy](https://github.com/BooperNet/deploy)**, use
`~/.local/share/boopernet-deploy/bin/wb` instead of `bin/wb`. It's the released
version, and always uses the released images. A `bin/wb` from a checkout can
start containers from local images that nobody has approved, so only use it for
development. See [Deploy](control/README.md#deploy).

`bin/wb build` then removes the old, now-untagged images it left behind:
`podman image prune -f --filter label=dev.boopernet.workbench.image`. Only
images carrying that label (set in the three Containerfiles) and no tag are
touched; tagged images, images in use, and other stacks' images are not. Pass
`--no-prune` to skip it. Images built before the labels existed don't match;
clean those up by hand.

**Claude token** (non-interactive runs). `claude setup-token` creates a
long-lived token that can only make model requests. **Runs never get it.**
Their `CLAUDE_CODE_OAUTH_TOKEN` is a placeholder, which the gateway swaps for
the real token on `api.anthropic.com`. Usage checks work the same way.

- Only the workbench's own credentials work on that host: the placeholder, or
  one you attached. An agent can't send data to someone else's Claude account
  with their key. It can still use your quota.
- To do this, the gateway decrypts the run's Claude traffic. It isn't logged or
  stored. Replies are streamed, with the real token removed if it ever appears.
  Requests over 20 MB fail, because they are sent before the token can be added.
- After `wb secret claude`, each workbench gets the new token at its next run,
  in a new gateway container.
- Interactive workbenches use their own claude.ai login, which their agent
  **can** read.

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
`PR: <url>`, `DONE: <what>`, `BLOCKED: <need>` or `FAILED: <why>`; `wb` records that, the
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
| Agents' requests | `bin/wb requests demo` |
| Decide on one | `echo '{"approve":true,"expiry":"run"}' \| bin/wb decide demo rq-…` (optional `narrowed`, `note`; a variable needs `value`) |
| Answer a question | `echo '{"approve":true,"option":0}' \| bin/wb decide demo rq-…` (or `"answer":"…"`; `{"approve":false}` dismisses it) |
| Take approved access back | `bin/wb revoke demo rq-…` |
| Clean up expired access | `bin/wb sweep` (the control plane does this every 5 s) |
| Claude usage (newest reading) | `bin/wb usage`; `--check` gets a new one with a tiny Claude run |
| Run an approved version of an issue | `echo '{"title":"…","body":"…"}' \| bin/wb run demo --issue '#3' --approved-stdin` (the issue isn't read from GitHub) |
| Stop one run | `bin/wb stop demo --run <id>` |

**Planner role.** `bin/wb create x --role planner --repo OWNER/NAME` (or
`"role": "planner"` in a spec) makes a workbench for planning, not coding. It
is headless only (`--mode run`) and read-only: whatever the spec says, every
repo gets contents, issues, pull requests and checks as `read`; a spec with a
write scope is refused (also by `wb set`), as is approving write access for
it. It has no credentials unless you attach them, and the role can't change
later. Its runs start from a free-text brief instead of an issue:

```bash
echo 'Plan a cache layer for the API' | bin/wb run x --brief -
```

The agent (system prompt: [`planner-system-prompt.md`](image/scripts/planner-system-prompt.md))
reads the repos and docs, looks at the stored credentials, researches with the
allowed hosts, calls `propose_plan` once and ends with `PROPOSED: <proposal
id>`, `BLOCKED: …` or `FAILED: …`. `wb` records `kind: "plan"` and `proposal`
in `run.json`. A planner run that ends without a stored proposal counts as
failed. Review proposals with `bin/wb proposals x`.

**Refining.** Feedback on a proposal is a normal resume of the planner run
(`bin/wb resume x <run> "fewer issues"`): the session and its research are
kept, the agent calls `propose_plan` again and the revision goes up. A run has
at most 5 revisions; the tool refuses a sixth. To refine an existing plan or
issue, start a planner run with `--target OWNER/REPO#N`:

```sh
echo '{"title": "...", "body": "...", "subIssues": [{"ref": "o/r#8", "title": "...", "body": "..."}]}' \
  | bin/wb run x --target o/r#7 --approved-stdin --brief "split the cache issue"
```

The stdin is the same shape as `--approved-stdin` plus the existing
`subIssues`. The prompt shows the agent that approved text, and the proposal
then holds edits: issues with `replaces: <issue ref>` carry the complete new
title and body, issues without it are new, and `dependsOn` may name existing
issue refs. The agent never writes to the issue; the control plane applies an
edit only when you accept it. Rebuild the image
(`bin/wb build`, then `recreate`) to get the prompt.

**What survives a resume.** A resume continues the same Claude session in the
same checkout, `/workspace/runs/<first run id>/<repo>`. Only the newest
`runs_keep` (3) checkouts are kept, but a running or blocked run's checkout is
never pruned. If a checkout is gone anyway (for example, for a finished PR
that is sent back), it is cloned again on the default branch and the agent is
told. Pushed work survives; uncommitted and unpushed work doesn't. If cloning
fails, the resume fails and says why. Repositories approved since the last
round are cloned next to the checkout. Every resume also tells the agent about
decisions it hasn't seen.

**Usage readings** come from Claude Code's `rate_limit_event`, which isn't
documented and may change. A missing or odd reading counts as unknown, never as
zero. `wb usage --check` runs Claude for one turn with no tools, volumes or
repositories, behind its own temporary gateway (`_usage`) that only allows
`api.anthropic.com`.

**Interactive workbench** (Remote Control behind the gateway). Create it in
the panel (Mode: Interactive), which opens its **login console**, or on the
Mac:

```sh
bin/wb create pair --repo BooperNet/sandbox --mode rc
podman exec -it wb-pair-rc claude auth login     # or the panel's login console
podman exec -it wb-pair-rc tmux attach -t rc     # if Remote Control asks something; Ctrl-b d
```

The login console isn't a terminal. The control plane runs only
`claude auth login --claudeai` in the rc container, shows its link only if it
is claude.ai's authorize page, and sends back nothing but the code you paste.
It shows Remote Control's tmux screen as untrusted text, and answers its
prompts with a fixed set of keys (Enter, y, n, 1, 2, 3, arrows, Esc). The login
lives in the home volume. Sessions get the `workbench` MCP tools (requests,
`request_preview`) and the rules in
[`image/scripts/interactive.md`](image/scripts/interactive.md), and the
checkouts are trusted without the folder-trust prompt. Both are set up again
at each start, so existing rc containers get them after `wb recreate`. In an
interactive session, requests have no run: approve them for a time, and the
agent checks `check_requests` instead of ending BLOCKED.

Gateways and rc containers have `restart: unless-stopped`, so
`podman-restart.service` brings them back after a VM restart.

## Previews

A workbench can show a web server it runs (a dev server, say) in your browser
at `https://pv-<name>.boopernet.dev`, behind Cloudflare Access. It's off by
default. Turn it on with a port, or let an agent ask for one with
`request_preview` and approve it like any other request:

```sh
bin/wb create web --repo BooperNet/sandbox --mode rc --preview 5173
bin/wb preview web 3000     # change the port
bin/wb preview web off      # turn it off (approved requests: wb revoke)
bin/wb preview web          # what's shown, and where
```

The panel has the same switch when you create a workbench and in its settings.
An approved request lasts until it expires; the setting wins over it.

```text
cloudflared ─▶ wb-preview-router ─▶ wb-<name>-preview ─▶ wb-<name>-workbench:<port>
(*.boopernet.dev)  (tunnel network)   (tunnel + wb-<name>)    (rc or run container)
```

- **The router** (one for all workbenches) only maps `pv-<name>` to that
  workbench's sidecar. It's on the tunnel network only, holds no secrets, and
  never joins a workbench's network, so one workbench can't reach another's
  preview.
- **The sidecar** runs only while the preview is on and the gateway runs, and
  never while the workbench is locked. It verifies the Access JWT itself
  (signature, issuer, the previews app's AUD, your email), so anything else on
  the tunnel network, and the workbench itself, gets a 403. Then it removes
  Access's headers and `CF_*` cookies, so the agent's code never sees your
  token, and drops `Set-Cookie` headers with a `Domain`, which would reach your
  other services. Both run [`gateway/preview.py`](gateway/preview.py) in the
  gateway image.
- **The server** must listen on `0.0.0.0`. Workbenches get `WB_PREVIEW_URL`,
  and Vite accepts the preview's host name through
  `__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS`. Other dev servers that check the
  Host header need it added to their allowed hosts.
- **The page is the agent's.** It's on a boopernet.dev address, so treat it as
  untrusted: don't sign in or approve anything on it. Every service on
  boopernet.dev must reject writes from a foreign `Origin`, as the control
  plane and phone-remote do, because a preview is on the same site.

One-time setup: the infra change (wildcard DNS, Tunnel route and Access app
for `*.boopernet.dev`), then store its AUD (`terraform output -raw
preview_access_aud`) with `bin/wb secret preview-access-aud`. The email list
is phone-remote's secret, `phone_remote_allowed_emails`. Existing rc
containers get the `wb-<name>-workbench` alias when they're recreated.

## Remote Control trial

`compose.yaml` is the Phase 0 trial: one container named `workbench` with
**no gateway** (direct outbound access). It uses the same image (`image/`)
with `WORKBENCH_MODE=rc`. See git history for its setup notes; new interactive
work should use `bin/wb create --mode rc` instead.

## Tests

```sh
make test     # gateway addon, wb CLI and run script, all in containers
python3 -m unittest discover -s tests   # wb CLI and run script, without containers
bin/wb test <name>   # live leak/policy checks against a running workbench
```

CI runs these for every PR, except `wb test`, along with the control plane's
tests and all three image builds. The ruleset on `main` should only require the
`result` check. Files in [`.github/CODEOWNERS`](.github/CODEOWNERS) need the
owner's review: CI, builds, dependencies, agent instructions, what agents can
reach, and the control plane's access, merge and approval code. Other changes
merge automatically once CI passes, and only run live after the owner approves a
release.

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
- When access expires or is revoked, new connections are refused but ones that
  are already open aren't cut.
- A temporary write grant ends when the gateway drops its token. A GitHub
  token minted earlier stays valid at GitHub for up to an hour, but only the
  gateway has it.
- Interactive workbenches don't have the request tools yet (Phase 6).
- The egress log grows without rotation (Phase 7).
- The Podman machine has 2 GiB. A run container is capped at 1 GiB and an rc
  container at 1.5 GiB; more than one or two concurrent workbenches needs more
  RAM.
- Policy is pushed into the gateway with `podman exec` because the Podman
  machine's virtiofs serves stale file content to long-running processes for
  a few seconds. The control plane will do the same through the Podman API.
