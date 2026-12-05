# Workbench control plane

Phone-first control panel for workbenches (plan Phases 3-5): a Fastify API
(`src/server/`) and a React client (`src/web/`), served together at
`https://workbench.boopernet.dev` behind Cloudflare Access.

The server drives workbenches through `bin/wb`, the one implementation of
policy, gateway and container handling, and shares its state in `$WB_HOME`.
GitHub reads use a read-only App installation token. Reviews and merges use
your own token from the App's OAuth flow, so approvals are yours, never the
bot's.

**Live today:** standalone headless workbenches (create with per-repo
permissions, hosts and credentials; start, stop, destroy; log-only), runs
(start on an issue, live log, stop, resume a blocked run), agent requests
(approve, narrow, deny, revoke; answer questions; blocked runs resume by
themselves), plans and the scheduler, plain variables, phone
notifications, network rules,
credentials, PR approve / merge / send back, the audit log and egress.
**Interactive workbenches** (Phase 6): created here, logged in to claude.ai
through the login console (`src/server/login.ts`: only `claude auth login`,
the pasted code, and fixed keys for Remote Control's prompts). Linking one to
a plan isn't live yet. **Still mock data** (`?mock`, or when no server
answers): deployments. In live mode those parts are hidden or empty.

```sh
npm install
npm run dev:server  # API on 127.0.0.1:8091, AUTH_MODE=dev (loopback only)
npm run dev         # UI on http://127.0.0.1:5180, proxies /api and /auth
npm test            # store, rules, server API and stream parsing
npm run typecheck
npm run build       # dist/web + dist/server
```

In dev, `GITHUB_DEV_TOKEN=$(gh auth token) npm run dev:server` stands in
for both the App and your OAuth token (refused unless `AUTH_MODE=dev`).
Without it, GitHub parts show an error banner. Open `?mock` for the mockup.

## Agent requests

Every 5 seconds the server reads new requests from `$WB_HOME`, adds them to
the audit log, and runs `wb sweep` where something could have expired.
Decisions go through `wb decide`, which checks again that they only narrow
what was asked. When a run is blocked and all its requests are decided
(approved, denied, answered or dismissed), the server resumes it, unless the workbench is stopped or
busy. After five failed attempts it shows an error in the Inbox instead.

**Only `DONE:` finishes a run.** A run whose last line was `PR:` is shown as
"PR opened, waiting" (status `pr-opened`), not Done: the agent hasn't said it
is finished, and you may send it back for more. `Run.pr` is the latest PR and
`Run.prs` lists every round's PR, oldest first.

A question and its options are the agent's text, so you select an option and
then send it. The reserved variable names in `src/web/credentials.ts` mirror
`bin/wb`; a test fails if they differ.

**Phone notifications** use [ntfy](https://ntfy.sh) and are off until you turn
them on under **Activity**:

1. Choose **Turn on**. The server generates a random topic.
2. Install the ntfy app and subscribe to the topic shown there.
3. Choose **Send test**.

The topic is the only protection, so treat it like a password. **New topic**
replaces it. Messages hold only the workbench name and the kind of event (for
example `demo: network access request`), never agent text, and no link. The
ntfy server can read them. Set `NTFY_SERVER` (https) to use another server.
The topic is stored in `$WB_HOME/control/notify.json` (mode 0600).

## Plans and the scheduler

A plan is a parent issue with sub-issues, plus a GitHub Project with
**Priority** (P0, P1, P2) and the queue order. A missing Priority field is
created; a field that doesn't fit is an error and is never changed. An
**Estimate** field left by older versions is ignored, not removed.

A **standalone issue** is one issue outside any plan, queued to run in a
headless workbench you pick (one that can reach its repository, plan-linked
ones too). Add one from **Unplanned → Run on its own…**, or move a plan issue
there. It is approved, scheduled, merged and finished like a plan issue, with
its own priority, and can be put on hold. The server reads plans with an App token that can only read, and
writes with your own token. Agents' tokens have no Projects permission.

Approved versions, attempts, setups and usage settings are in
`$WB_HOME/control/plans.json`. **Back it up.** If it can't be read, the server
won't start: without it, issues could run again.

- **Approving** covers exactly the version you were shown. Text that isn't
  approved yet is shown as source, with invisible characters written out. If
  the issue has changed since, approving, editing and reverting are refused.
- **Done** means you closed the issue as completed or merged its PR. Closed by
  an agent, or as not planned, doesn't count. The Project's Status isn't used:
  GitHub sets it to Done for any closed issue.
  A PR merged by the [merge bot](#automatic-merges) also counts, but only from
  the control plane's own record. A run may name several PRs; the bot merges
  them one after the other, and the issue is done with the last one. With one
  PR (the usual case) it is done when that PR is merged. A run that ends with
  DONE is done too, once the bot has merged every PR it named (right away if
  it named none). Until all its PRs are merged, the issue isn't done.
- **Complete** (on the plan, or in its settings) closes the plan's open
  issues and its parent issue as completed, as you, and removes the plan.
  **Delete** does the same as not planned; issues already done stay
  completed. Both pause the plan first, are refused while one of its runs is
  going, and ask whether to keep or destroy its workbench. If an issue can't
  be closed, the plan stays, paused, so you can try again. A plan whose
  issues GitHub can't read can still be removed without changing GitHub.
- **Model**: a headless workbench's runs use its model (Claude Code's default
  unless you pick one, when you create it or in its settings). A run you start
  by hand can use another, and keeps it when resumed. `wb model NAME MODEL`
  sets it from the command line.
- **The scheduler** starts the first ready issue across plans and standalone
  issues (priority, then plan order, then place), with the approved title and
  body on stdin. A workbench runs one issue at a time, so a plan's issues run
  one after the other; runs in different workbenches go at the same time, up
  to **Scheduled runs at once** (2 by default). Interactive sessions don't
  count, and a run waiting for you doesn't either. It reads the issue again
  just before each start, and saves the attempt first, so a crash can't run
  it twice. Only you can run an issue again. **Run now** skips the usage,
  limit and dependency checks, and still runs the approved version.
- **Usage:** a new run starts only with a reading less than 10 minutes old,
  and while every window is below the share kept for you (30% of the 5-hour
  window and 20% of the weekly one by default). A run that's going may use
  some of the reserve; only new starts wait. There are no estimates. An
  outdated reading is refreshed when an issue is ready, at most every 10
  minutes, or less often while waiting for quota. Change these under
  **Plans → Usage settings**.
- **A plan or standalone issue pauses** when a run couldn't be started, or
  its workbench is unlinked or destroyed.
- **Finishing an issue that has no PR.** An agent never closes its own
  issue. In a repository with [automatic merges](#automatic-merges), a run
  that ends with `DONE` and names no PR finishes the issue: the merge bot
  records it (`finished` in `plans.json`, audited as `finished issue`) under
  the same conditions as a merge (the plan is running, the issue is still the
  approved version and open), and issues that only waited for it can start.
  The issue stays open on GitHub; close it when you like. The agent's word
  isn't checked, so in other repositories such a run shows up in the Inbox
  under **Finished without a PR**, with the agent's result as untrusted text,
  and you get a notification. Check the result, then **Mark as done** (closes
  it as completed, as you) or **Run again**. A run that opened a PR is
  finished by merging the PR.
- **Delete** closes an issue as not planned, as you, and takes it out of its
  plan or the standalone queue. It can be reopened on GitHub. Issues that
  depend on it keep waiting until you remove the dependency. Neither Mark as
  done nor Delete works while its run is starting, going or waiting for you,
  and both are refused if the issue changed since you opened it.
- **Move** takes an issue to another plan whose setup has its repository, or
  to the standalone queue. It stays approved only if the version on GitHub is
  the approved one, and keeps its dependencies.
- **Removing a plan** (plan settings) changes nothing on GitHub. Past runs are
  remembered, so its issues don't run again by themselves in another plan.
  Remove a plan before or after deleting its Project: until then, it shows an
  error and the Unplanned list can stay empty.
- **Adding an Unplanned issue** keeps the dependencies it already has. If it's
  a sub-issue of another issue in the plan (agents split up work this way), it
  moves directly under the plan's parent. If its parent is outside the plan,
  it's refused before anything changes.
- **Setup:** a linked workbench gets its setup from its plan, and plan issues
  can only be run from the plan. Which agent edited an issue is a best guess
  from the gateway logs; it's shown as just "agent" if it isn't clear.

The GitHub App needs the organization permission **Projects: read and write**.
After changing it, approve it for the installation and reconnect GitHub in the
control panel.

## Approving pull requests

The page refreshes by itself, so a PR can get new commits while you're reading
it. An approval or merge only covers the commit shown on the card (its short
hash) when you press the button:

- **Diff** compares two fixed commits, so it can't change while you read it.
  Opening it first is up to you. If you did and the PR has changed since, the
  card says so.
- The page sends the commit shown on the card. The server refuses if the PR has changed, is
  closed, or isn't for `main`. In a PR for another branch, the diff can leave out
  code, and the PR could be pointed at `main` later without a new commit.
- GitHub is told the exact commit to approve and merge. Right after approving,
  the server checks the PR again. If it has changed, or can't be checked, the
  approval is withdrawn and nothing is merged. If it can't be withdrawn, you're
  told to dismiss your review on GitHub.
- For PRs that the merge bot handles, **Approve** is enough. **Merge it
  myself…** is there in case the bot gets stuck. That merge isn't in the bot's
  records, so dependent issues wait until you've closed the issue as completed.

Opening the diff doesn't show that it was read. Approvals made on GitHub don't
get these extra checks.

**Close…** closes a PR without merging it, as you, after an optional comment.
Its branch, issue and run stay as they are.

**Remove from plan…** (on the issue's page) takes an issue out of a plan. It
clears its approval first, then removes it from the Project and unlinks it from
the plan's parent issue. If GitHub fails partway, the issue can't run, and you
can try again. It's refused while its run is active or its PR is being merged.
The issue itself doesn't change, and its last attempt is remembered, so it won't
run again by itself.

## Automatic merges

The merge bot merges the PRs of approved plan issues, so that issues depending
on them can start. **It's off unless `config.json` lists the repository**, with
the check that must pass:

```json
"automerge": {
  "app_id": "6011346",
  "installation_id": "187927895",
  "login": "boopernet-merge[bot]",
  "repos": { "BooperNet/hello": "ci / result" }
}
```

It uses its own GitHub App, with its key in the Podman secret `merge_bot_key`
(`MERGE_APP_KEY_FILE`). The secret must exist even if automatic merges are off.
Each repository needs the three rulesets in the
[delivery plan](https://github.com/BooperNet/docs/blob/main/autonomous-delivery-plan.md#github-rules).
The App may only bypass "who can update `main`", and only for pull requests.
**Never let it bypass the other rulesets.** Without that bypass, GitHub refuses
its merges.

**To stop it:** take the repository out of `config.json`, or pause the plan. Both
are checked again before each change, so no restart is needed. A request that
has already been sent can still go through.

A PR is merged only if:

- its run was started from a plan, and used the version of the issue that's
  approved now. The issue is still open and unchanged.
- an agent opened it after the run started, from a `wb/` branch in the
  repository itself, to `main`. The agent's message only says where to look. One
  PR can't finish two issues.
- its commit is the one found after the run's last round ended, or GitHub's
  signed update of it with `main`, made for the merge bot. Any other push stops
  it, also if you approve the issue again.
- the check passed on that commit, in GitHub Actions. It includes the latest
  `main`, and the merge names the exact commit.
- the same check passes on `main`, the repository has an approved release in
  `deploy`, and fewer than 5 commits are waiting to be released.

What else it does:

- **Out of date:** it updates the PR with `main`, and CI runs again.
- **Failed CI or conflicts:** it sends the PR back to its agent, at most twice
  per attempt.
- **Needs you:** for example, a protected file waiting for your review. Approve
  its PR, and the bot merges it, usually within about 20 seconds. It looks for
  your approval of its saved commit in each round, and tries once per approval.
  The issue says why it's waiting. You get one notification when it starts to need you, if
  notifications are on. If GitHub refuses a change, it tries again after 5
  minutes.
- **Records:** each merge is saved in `plans.json` with its PR and commits. Only
  that record (or a `finished` one, for a DONE run without a PR) makes an
  automatically merged issue done. `Closes #n` and issues
  closed by bots don't count. If the answer to a merge is lost, it's only
  recorded if GitHub says that the bot merged the saved commit. Running the
  issue again removes the record.

**Limits:**

- **Issues stay open on GitHub** after an automatic merge, also with
  `Closes #n`. In tests, GitHub didn't close them. The App has no access to
  issues, which is probably why. Don't give it access just to close them: that
  could let agents close any issue with `Closes #n`. Close them yourself.
- The commit is read shortly after a round ends, so another agent that can push
  to the repository could change it before then.
- If `main` fails its check, nothing is merged there, so you need to merge the
  fix yourself.
- Passing checks doesn't make `main` trusted. Only approved releases go live
  through the deployer.

### Dependabot updates

A second bot merges Dependabot's patch and minor updates of npm packages and
GitHub Actions. It has **its own GitHub App**, because it must bypass the
"protected files" ruleset: Dependabot only changes protected files. The merge
bot above must never get that bypass, so agents' changes to protected files
still wait for you.

```json
"automerge": {
  "...": "the merge bot, as above",
  "dependabot": {
    "app_id": "…",
    "installation_id": "…",
    "login": "boopernet-deps[bot]",
    "repos": ["BooperNet/hello", "BooperNet/phone-remote", "BooperNet/workbench"]
  }
}
```

Each repository must also be in `automerge.repos`, whose check it uses. Its key
is the Podman secret `deps_bot_key` (`DEPS_APP_KEY_FILE`). Without the key, or
with anything unclear in this part of `config.json`, it's off; the merge bot
isn't affected.

**The App** needs Contents, Pull requests and Workflows (write), Checks and
Metadata (read), and nothing else. Install it only on those repositories. In
each, add it as a bypass actor, for pull requests only, to "who can update
`main`" and "protected files". Never to "main integrity".

A Dependabot PR is merged only if:

- Dependabot opened it, from a `dependabot/` branch in the repository itself,
  for `main`. It isn't a draft. Agents can only push to `wb/` branches.
- it only modifies `package.json`, `package-lock.json` or workflow files.
  Nothing is added, removed or renamed. Docker base images always wait for you.
- every commit is Dependabot's, signed by GitHub, or GitHub's signed update with
  `main` made for this bot.
- Dependabot's commit message lists every update, and each one is a patch or
  minor update. A minor update below 1.0 waits for you.
- the check passed on that commit, and the same holds for `main` as for the merge
  bot: the check passes, there's an approved release, and fewer than 5 commits
  wait for it. The merge names the exact commit.

New releases wait for the `cooldown` in each repository's `dependabot.yml` (7
days) before Dependabot opens a PR. If the PR is behind `main`, it updates the
PR. If anything else is wrong, the PR shows why, and you get one notification
for it; review it as usual. **To stop it:** remove `dependabot` from
`config.json`, or a repository from its list. That's checked again before each
change.

## Jobs

Standing tasks the control plane runs in their own workbench, with role `job`:
read-only access, headless, and runs that start from the job's instructions.
A job hands in its result with the `submit_result` tool. That's data only: the
control plane checks it against the job's format before anything is done with
it. Jobs are defined in [`jobs/`](../jobs), which comes with the release, so a
job can't widen itself. Their runs count toward the limit on runs at once and
the usage reserve, and a waiting job goes before plan issues.

### Release review

For each open release PR in deploy (one that changes `release.json`), once per
head commit:

1. The control plane works out which PRs the release brings, who merged them,
   and for the merge bot's merges, its record of the approved issue. A merge
   by anyone else, a merge bot merge without a record, or a commit without a
   PR fails the review whatever the model says.
2. It posts `release-review` as "in progress" and starts a run in the
   `release-review` workbench with the job's instructions and those facts.
   The workbench can read the apps' repositories, not deploy.
3. It posts the result: **failure** for a high finding, the control plane's
   own problems, files the reviewer didn't get to, a run that ended without a
   valid result, or one that took longer than the job's `maxMinutes`.
   Everything else passes, with its findings listed. Text from the model is
   made inert first: no mentions, links, images or HTML.

The reviewer can only fail a release, never approve one: you can still merge.
It's off unless `config.json` has

```json
"release_review": { "app_id": "…", "installation_id": "…", "owner": "BooperNet" }
```

and the Podman secret `review_bot_key` (`REVIEW_APP_KEY_FILE`) exists. **The
review App** needs Checks (write), Contents and Pull requests (read) and
Metadata, and is installed on deploy only. Its key is only in the control
plane. Never install the agents' App on deploy.

## Deploy

The control plane, the gateway and workbench images, and `wb` are released
together, from one approved commit in
[BooperNet/deploy](https://github.com/BooperNet/deploy). The deployer runs
`wb release <step>` from that commit:

- `test` runs the egress tests with the new images. It never uses a secret.
- `busy` stops the deployment if a run is active. The deployer asks before and
  after it stops the control plane.
- `backup` copies plans, settings and the audit log to `$WB_HOME/backups/`. It
  leaves out your GitHub sign-in, CA keys and other logs. **Nothing restores
  these copies by itself.** Older copies aren't removed.
- `switch` replaces the gateways of running workbenches, and **restarts
  interactive sessions that are running**. Their volumes are kept. Stopped and
  locked workbenches move when they're next started.
- `check` runs inside the new control plane. `/healthz` also works without
  Podman, so this checks Podman, `$WB_HOME` and the images.

A release must be able to read the state that the earlier one saved. Going back
doesn't restore it, so the earlier one must also be able to read the new state.
If it can't, say so in the release PR.

**The control plane can still change the deployer**, because its Podman access
reaches files on the Mac. Releases keep unapproved code out of it, but they
can't contain it if it's compromised while running.

The steps below are only for the first setup. Don't use `compose.yaml` here to
update a released control plane: that would run unapproved code.

`compose.yaml` runs the image (`Containerfile`, built from the repo root)
read-only, with no capabilities, on `boopernet-tunnel` as
`workbench-control:8080`. It mounts the Podman machine's rootless API socket
and `$WB_HOME` at its Mac path, with `keep-id`, so `wb` inside the container
works on the same files and containers as `bin/wb` on the Mac.

One-time setup:

1. **GitHub App** (`boopernet-workbench`): add the callback URL
   `https://workbench.boopernet.dev/auth/github/callback`, keep "Expire user
   authorization tokens" on, generate a client secret, then
   `read -rs S && printf '%s' "$S" | podman secret create wb_github_client_secret - && unset S`.
2. **infra**: merge the Access app + route PR and approve the `production`
   deployment.
3. `cd infra && terraform output -raw workbench_access_aud | podman secret create --replace workbench_access_aud -`
4. `podman compose up -d --build --force-recreate` here.

After a rebuild, remove the old control images (compose leaves them untagged;
the `control` label is set on the final stage only):

```sh
podman image prune -f --filter label=dev.boopernet.workbench.image
```

This removes only untagged images with that label, never tagged ones, images a
container uses, or other stacks' images. It is not hooked into compose.

Secrets used: `workbench_access_aud`, `phone_remote_allowed_emails` (the same
Access email list), `wb_github_app_key`, `wb_github_client_secret`,
`merge_bot_key`, `deps_bot_key`, `review_bot_key`.

| Path | Auth | What |
| --- | --- | --- |
| `/healthz` | none | liveness |
| `/api/state` | Access JWT | everything the UI shows, one snapshot (polled every 5 s) |
| `/api/...` writes | Access JWT + exact `Origin` | workbenches, runs, request decisions, notifications, rules, credentials, PR reviews |
| `/auth/github/start`, `/callback` | Access JWT | connect your GitHub account (OAuth state checked; only `GITHUB_ALLOWED_LOGIN`) |

## Services

The Services page can ask for a release PR, but the control plane never holds
the release bot's key and never writes to BooperNet/deploy. It writes
`{"action": "propose", "app": …}` to `WB_HOME/ops/requests/<id>.json`. The
deployer's LaunchAgent runs when that folder changes, runs the installed
`propose`, and writes its answer to `ops/results/<id>.json`. Each run also
writes `ops/status.json` (live commit and image, failed releases, the approved
release, automatic deploys paused). The page reads both. Merging the PR is
still the approval. Rollbacks stay in the terminal. Without a status file, the
page shows only the stacks. A request with no answer after 15 minutes stops
blocking a new one.

Open release PRs come from deploy's public API without a token, cached for
2 minutes. Only PRs by `boopernet-release[bot]` from a `release/<app>-…`
branch count, because anyone can open a PR on a public repository.

## Screens

| Route | What it shows |
| --- | --- |
| `#/inbox` | Everything waiting on you: agent requests (egress, credential, repo), blocked runs to answer, pending deployments, PRs to approve and merge |
| `#/workbenches` | Workbench list: mode (headless or interactive) and plan link (or standalone) |
| `#/workbenches/new` | Create form: mode, then a plan or standalone. Linked: the plan's setup (headless becomes the scheduler's workbench; a plan has at most one). Standalone: own setup (repos with per-repo permissions, credentials, hosts); a standalone headless one can start on an issue |
| `#/workbenches/<name>[/runs\|/settings]` | Overview, runs; settings: linked workbenches show the plan's setup plus additions from approved requests and can unlink; standalone ones edit their host and credential checklists and can link to a plan. Gateway mode, stop/start/destroy |
| `#/runs/<id>` | Live run log (agent text, tool calls, gateway decisions), outcome, usage, resume |
| `#/plans/ask[/<run>]` | Ask the planner: brief (Markdown), repos it may read, then the live run log; its questions arrive in the Inbox |
| `#/plans/proposals/<id>` | Review a planner proposal (phone-first): summary, risks and questions as untrusted text; "What Create plan sets up" (every issue, repos and permissions, network limits and hosts with wildcards flagged, credentials and whether the agent can read them, variables with their values; nothing is active before Create plan); issues by phase with their full descriptions (edit, drop, merge, add); the workbench setup with "Changed from plan" and reset per field (log-only always starts off, and turning it on needs a confirmation); what it needs (write-only credential values or "I'll add it later", hosts you can narrow, and steps for you outside the workbench, which go into the plan's description as a task list and needn't be done first); diff against the previous revision this page saw; Create plan, Ask for changes, Reject. A new proposal also shows in the Inbox and the Plans list |
| `#/plans`, `#/plans/new` | Plans, standalone issues, the Unplanned list, usage (runs going, reserve, settings); new plan: parent issue (Markdown), GitHub Project, workbench (new or existing) and its setup |
| `#/plans/<id>`, `#/plans/<id>/settings` | Queue (priority, then position, ↑↓, links to GitHub), new issue, description; settings: title, description, Project, setup (applied to the plan's workbench), scheduler |
| `#/plans/<id>/issues/<owner%2Frepo%23n>` | Issue in a plan, or a standalone issue (`<id>` is `si-…`): link to GitHub, Markdown description, approval state, diff since your last approval (title, description source, dependencies) with who changed it; approve / revert / edit; run now; mark as done, move, remove, delete; hold (standalone) |
| `#/plans/unplanned` | Issues created by agents or on GitHub that aren't in a plan: add to a plan or run on its own in a workbench (both approve it), or close as not planned |
| `#/services` | Every Compose stack on the Podman machine, live or not (workbench containers are on Workbenches). Pause (stop), Start and Reset (restart) through the Podman socket, after a confirmation, written to the audit log. The control plane has no buttons for itself, and the Tunnel can only be restarted. Apps released through deploy also show the live commit, an approved release waiting to deploy, a failed deploy, new commits on `main` (untrusted text), and the release bot's open PRs. **Propose release** asks the deployer to run `propose` (see [Services](#services)) |
| `#/activity/audit`, `#/activity/egress` | Append-only audit log; egress across workbenches (denied, credential used) |
| `#/access/network` | Network rules: the base hosts every workbench gets, and the opt-in library. Add, edit (host, note, tier), delete; renames and deletes apply to every workbench using the rule |
| `#/access/credentials[/<name>]` | Stored credentials: who uses them under which variable; edit hosts, header, scope, delivery and default variable; replace the value (write-only); detach; delete |
| `#/console/<name>` | Login console for interactive workbenches: runs only `claude auth login` and the Remote Control prompt |

Below 900 px there's a bottom tab bar; above it, a sidebar.

## Design rules it encodes

- **Agent text is untrusted.** Request reasons, blocked-run questions and log
  text are shown verbatim, in a marked box, with no links or markdown. The
  exact domain, credential and scope are shown separately and prominently.
- **No one-tap approval for risky requests.** Wildcards, credentials and repo
  access open a review sheet. Approvals can only **narrow** what was asked
  (a host within the requested pattern, read instead of write) and always
  carry an expiry.
- **The user approves as themselves.** PR merges and deployment approvals go
  through the user's GitHub identity, never the bot's. Merge is disabled
  while checks fail or are running.
- **Per-repo permissions.** Each repo gets its own Code / Pull requests /
  Issues / Actions / Checks access (presets: Read, Read & write, Custom).
  Repos with the same permissions share one installation token; the gateway
  picks the token by the repo a request targets. Actions and checks are
  read-only, and excluded repos (infra) can't be picked.
- **Credentials are environment variables.** A checklist of stored
  credentials, like the host list. *Injected* ones put a placeholder in the
  variable and the gateway adds the real value in a header, on the
  credential's hosts only (those hosts join the allowlist). *Exposed* ones
  (database URLs and other non-HTTP clients) put the real value in the
  variable, with a warning. Values are entered once, write-only. Variable
  names are validated and can't shadow what the workbench sets itself
  (`GH_TOKEN`, proxy and CA variables). Approving a credential request
  attaches it with an expiry.
- **The planner proposes, accept is the only way in.** The planner workbench
  is read-only (read grants, gateway deny rules) and is never a plan's or an
  issue's workbench. Its proposal is data shown as untrusted text, with no
  HTML or links. It holds no credential values; `needs` are only a list of
  things for you to do or add, and grant nothing. Nothing in setup changes
  until you choose Create plan.
- **Plans recommend, you decide.** A plan's `workbench` block (and an issue's
  additions) pre-fill the form; any change shows "Changed from plan" with a
  reset.
- **Mirror GitHub.** A plan is a parent issue with sub-issues plus a GitHub
  Project. Issue text is the GitHub title and Markdown body, nothing parsed
  out of it. Dependencies are GitHub "blocked by" links; priority and
  order are Project fields. The editor is GitHub-style Markdown (toolbar,
  Write/Preview); the renderer never passes HTML through and shows link
  hosts, since agents write issue text.
- **Approved versions.** Agents can create, edit and comment on issues. The
  control plane keeps the last version you approved; runs use it, and the
  scheduler skips issues that are unapproved or changed since approval.
  Changes show as a diff with who made them (agents are identified by the
  gateway). Your own edits are approved as you save. Agent-created issues
  land in Unplanned. Priority and order stay yours.
- **Workbenches are headless or interactive, linked to a plan or
  standalone.** Setup is control-plane data, never read from issues (agents
  can edit them). A plan's setup applies to every workbench linked to it;
  approved requests are kept as additions. Unlinking keeps the setup.
- **Quota applies only to scheduled work.** The usage panel shows each
  window's use against the share kept for you, how many runs are going out
  of how many may, and whether the reading is current.

## Structure

- `src/shared/types.ts`: the data the control plane API will serve. The
  Phase 3 server implements these shapes.
- `src/web/store.ts`: mock state and actions (`applyDecision`, `quotaCheck`
  and the rest), replaced by API calls later.
- `src/web/mock.ts`: mock data, timestamps relative to page load.
- `src/web/screens/`, `src/web/components/`: React 19, no router or UI
  library; hash routing in `router.ts`.

The pure parts of proposal review (draft, changed-from-plan, drop/merge, revision diff, checks before Create) are in `src/web/proposal.ts`, tested in `test/proposal.test.ts`.

## Run end-to-end check

Run this by hand after changes to runs, the prompt, or the Inbox and run
pages. Use a toy repo you own and a workbench with write access to it.

1. Start a run on a toy issue that needs a change and has one open choice
   (say, which colour). The run page shows the live log.
2. The agent opens a PR and ends with `PR:`. The run shows "PR opened,
   waiting" (not Done) and the PR is in the Inbox.
3. The agent asks a question (`ask_user`). The Inbox shows it with its
   options, marked "untrusted, written by the agent". Pick an answer. The run
   resumes by itself and the run page shows "2 rounds".
4. The agent updates or opens a second PR and ends with `PR:` again. The run
   page lists both PRs (`Run.prs`); the Inbox shows the latest.
5. The agent ends with `DONE:`. Only now is the run Done, its result shown as
   untrusted text. Merging the PRs doesn't finish the issue by itself unless
   they are the run's last PR(s); otherwise mark it done.
6. Check the text boxes: a question or result containing `<b>x</b>`,
   `[link](https://example.com)` or `javascript:` appears verbatim, with no
   markup or links. This includes the text of a `FAILED:` run.
7. Clean up: close the toy issue and PRs, `bin/wb destroy` the workbench.

`test/server.test.ts` covers the round bookkeeping (status, `rounds`, `prs`)
for this sequence without containers.

## Planner end-to-end check

Run this by hand after changes to the planner, the scheduler or the gateway.
Use a toy repo you own (with a few files and no secrets).

1. `bin/wb build` and restart the control plane. In the app, open
   **Plans → Ask the planner**, pick the toy repo, and write a brief such as
   "Add a CONTRIBUTING.md and a CI workflow that runs tests". The planner
   workbench is created (role planner, read grants only).
2. `bin/wb test planner` passes, including "issue creation … refused" and
   "contents write … refused".
3. Follow the run log. It ends with `PROPOSED: <id>`; the proposal arrives in
   the Inbox. A run that ends without a proposal shows as failed.
4. Open the proposal. Check that summary, risks and questions are plain text,
   and "What Create plan sets up" lists every issue, grant, host and
   credential (none with a value). Edit one issue, and ask for changes; a new
   revision appears with a diff.
5. Create plan. The parent issue, sub-issues and Project exist on GitHub, and
   the plan's workbench holds the setup. Nothing was created before this step.
6. Approve the first issue (and the plan's others as you wish), then switch
   the plan's scheduler on. Within a minute the first ready issue starts, in
   the plan's workbench and not the planner's, using the approved text.
7. Try linking the planner workbench to a plan: it is refused.
8. Clean up: close the toy issues, remove the plan, `bin/wb destroy` any
   workbench you made.

Last run: not yet. The first run is tracked in #18.

## Planner API

The server runs and reviews the planner workbench (`PLANNER_WORKBENCH`, default
`planner`). It is created or reused when you start a run, with the repos you
pick (read-only), and is never a plan's workbench.

| Endpoint | What it does |
|---|---|
| `POST /api/planner/runs` `{brief, repos}` | `wb run --brief -` on the planner workbench |
| `POST /api/planner/proposals/<id>/refine` `{feedback}` | resumes the run; the agent stores a new revision (new ID) |
| `POST /api/planner/refinements` `{brief, ref}` | refines an existing plan or issue: `wb run --target <ref> --approved-stdin --brief <brief>` with its approved text and sub-issues on stdin (below) |
| `POST /api/planner/proposals/<id>/accept-edits` | applies a refinement's edits and new issues (below) |
| `POST /api/planner/proposals/<id>/accept` | creates what you edited, in steps (below) |
| `POST /api/planner/proposals/<id>/reject` | marks it rejected |

`/api/state` has `proposals` (`id`, `revision`, `run`, `status`
`draft|accepted|rejected`, `hash`, `content`) and `planner`. Accept sends the
`revision` and `hash` you saw; a replaced or changed proposal is refused (409).
Steps, each saved in `plans.json` when done: Project, parent issue and
sub-issues in dependency order (with "blocked by", Project fields and queue
order, using your token); the plan, with each issue approved; new hosts as
`source: "plan"` library rules; credentials you typed a value for; the
workbench setup (new or existing headless one); then accepted. The workbench
comes last because its setup uses the credentials. After a failure, send the
same request again: finished steps are skipped, and an issue that was created
just before a crash is found by a marker comment in its body, so none is made
twice. A retry with other content is refused. Credential values aren't stored,
so type them again on a retry. Start, refine, accept and reject are audited.

**Refining.** A proposal has at most 5 revisions: `refine` is refused (409)
after the fifth, and the agent's `propose_plan` is too. `refine` resumes the
run, so the session is kept. `POST /api/planner/refinements` takes a `ref`
(`owner/repo#n`): a plan's parent issue, or an issue in a plan or queued on its
own (anything else is 404). The server reads it, starts the planner run with
`--target` and the issue's title, body and sub-issues, and saves what the run
was shown (`targets` in `plans.json`, with a hash of each version, as
`target` on the proposal in `/api/state`). Its proposal holds issues with
`replaces: <ref>` (edits) and new ones, and can't be accepted as a plan.
`accept-edits` sends `revision`, `hash`, `edits` (`ref`, the `hash` of the
version shown, the title, body, `blockedBy` and priority you wrote) and
`creates` (new issues, `dependsOn` a key or an issue ref). Nothing is written
if any edited issue changed on GitHub since the run was shown it (409): the
edits go through the usual issue edit, which saves the text to GitHub with your
token and approves exactly that version (the diff since the last approval is
the plan's usual one) and audits `edited issue`; then `accepted plan edits` is
audited. A retry skips finished edits. In the web app, **Refine with the
planner** on a plan or an approved issue starts one; its review screen shows
each edit as a diff against the version the planner was shown (title,
description, dependencies), lets you change or leave out each edit and new
issue, and **Apply** sends `accept-edits`. Edits to issues the run wasn't
shown are listed and left out.
