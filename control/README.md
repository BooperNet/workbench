# Workbench control panel (mockup)

Phone-first UI for the control plane (plan Phase 3 and later), running on mock
data. Every action changes this page's in-memory state and writes an audit
entry, the way the real service will. Nothing talks to Podman or GitHub yet.

```sh
npm install
npm run dev        # http://127.0.0.1:5180 (local only)
npm test           # store, routing and rule logic
npm run typecheck
npm run build      # dist/web
```

## Screens

| Route | What it shows |
| --- | --- |
| `#/inbox` | Everything waiting on you: agent requests (egress, credential, repo), blocked runs to answer, pending deployments, PRs to approve and merge |
| `#/workbenches` | Workbench list: mode (headless or interactive) and plan link (or standalone) |
| `#/workbenches/new` | Create form: mode, then a plan or standalone. Linked: the plan's setup (headless becomes the scheduler's workbench; a plan has at most one). Standalone: own setup (repos with per-repo permissions, credentials, hosts); a standalone headless one can start on an issue |
| `#/workbenches/<name>[/runs\|/settings]` | Overview, runs; settings: linked workbenches show the plan's setup plus additions from approved requests and can unlink; standalone ones edit their host and credential checklists and can link to a plan. Gateway mode, stop/start/destroy |
| `#/runs/<id>` | Live run log (agent text, tool calls, gateway decisions), outcome, usage against the estimate, resume |
| `#/plans`, `#/plans/new` | Plans, the Unplanned list, usage; new plan: parent issue (Markdown), GitHub Project, workbench (new or existing) and its setup |
| `#/plans/<id>`, `#/plans/<id>/settings` | Queue (priority, then position, ↑↓), new issue, description; settings: title, description, Project, setup (applied to the plan's workbench), scheduler |
| `#/plans/<id>/issues/<n>` | Issue: Markdown description, approval state, diff since your last approval (title, description source, dependencies, estimate) with who changed it; approve / revert / edit; run now |
| `#/plans/unplanned` | Issues created by agents or on GitHub that aren't in a plan: add to a plan (approves it) or close as not planned |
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
- **Plans recommend, you decide.** A plan's `workbench` block (and an issue's
  additions) pre-fill the form; any change shows "Changed from plan" with a
  reset.
- **Mirror GitHub.** A plan is a parent issue with sub-issues plus a GitHub
  Project. Issue text is the GitHub title and Markdown body, nothing parsed
  out of it. Dependencies are GitHub "blocked by" links; priority, estimate
  and order are Project fields. The editor is GitHub-style Markdown (toolbar,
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
- **Quota applies only to scheduled work.** The usage panel shows the
  interactive reserve, the next issue's estimate, and whether the reading is
  reported or estimated.

## Structure

- `src/shared/types.ts`: the data the control plane API will serve. The
  Phase 3 server implements these shapes.
- `src/web/store.ts`: mock state and actions (`applyDecision`, `quotaCheck`
  and the rest), replaced by API calls later.
- `src/web/mock.ts`: mock data, timestamps relative to page load.
- `src/web/screens/`, `src/web/components/`: React 19, no router or UI
  library; hash routing in `router.ts`.
