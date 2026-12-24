# Autonomous lab

The autonomous lab, where agents decide everything themselves (plan:
`autonomous-lab-plan.md` in BooperNet/docs). It runs in a
[Lima](https://lima-vm.io) VM (Fedora, `vz`) with its own kernel, next to the
Podman machine. Agents only ever get the unprivileged `lab` user and its
rootless Podman. Root, the firewall, DNS, the gateway and the heartbeat belong
to the Mac side.

## Setting it up

```sh
brew install lima
bin/lab create          # VM, provisioning, wall checks
# ~/.local/share/boopernet-lab/config.json (see below)
bin/lab secrets         # App key + Claude token: Proton Pass -> VM, never printed
bin/lab deploy          # code and config in, images built
bin/lab probe           # gateway and run setup, from a real lab container
bin/lab charter charter.md
bin/lab start
```

`config.json` stays on the Mac (and in the VM, as root's). It holds IDs, so it
isn't committed:

```json
{"org": "BooperLab", "app_id": "...", "installation_id": "...",
 "permissions": {"...": "the installation's permissions"},
 "git_name": "booperlabs[bot]", "git_email": "<bot id>+booperlabs[bot]@users.noreply.github.com",
 "trusted": ["<your login>", "booperlabs[bot]"],
 "ceiling": "five_hour=0.5,seven_day=0.95",
 "timezone": "Europe/Oslo", "active": "Sun 23:00-Fri 23:00", "weekly_share": 0.75,
 "night": {"hours": "23:00-07:00", "limits": "five_hour=1"}, "summary": "Fri 21:00-Sat 12:00",
 "interval_minutes": 2, "ceiling_backoff_minutes": 15, "model": "sonnet",
 "tiers": {"light": "haiku", "standard": "sonnet", "heavy": "opus"}, "max_runs": 1, "run_timeout_minutes": 60, "run_memory": "2g"}
```

How much the lab may use:

- `weekly_share` is the lab's share of the subscription's weekly window, spent
  evenly over its active hours. By any moment it may have used
  `weekly_share × (active hours so far this week / active hours in the week)`.
  When it's ahead of that line, new runs wait; when it's behind, it catches
  up. Its own use is the rise in the weekly reading between model replies a
  few minutes apart, so the user's use between its bursts isn't counted.
- `"release": "night"` hands the share out a day at a time instead: at the
  start of each night (`night.hours`), the line steps up by a day's share
  (`weekly_share` ÷ the nights in the week). The lab does the bulk of its work
  overnight, when the night 5-hour limit applies, and during the day spends
  only what it left. Unused share carries over to the next night.
- `active` is a weekly span of local time (`timezone`): no runs start outside
  it. Runs already going finish.
- `summary` is when the weekend summary is written: in that span one run a
  week, before any other, writes an issue labelled `weekend-summary` in the
  `lab` repo (`lab/summary-prompt.md`). It covers what to test, blockers only
  the user can resolve, what shipped, incidents and backups, the walls hit, and
  next week and spend. The gateway's refusals and the week's spend are put in
  its prompt, since runs can't read the gateway log. It's the only place the
  lab asks the user for anything: runs don't mention them elsewhere, and only
  label issues `user-blocker` for the summary to pick up. The Lab tab shows the
  latest summary under "Waiting on you".
- A run that pushes nothing (no `git push` through the gateway) is idle.
  After `idle_after_runs` idle runs in a row (default 3), new runs start at
  most every `idle_backoff_minutes` (default 30) until one pushes again or
  `bin/lab note` changes the note. The Lab tab shows "Idle". The run prompt
  also tells runs that an empty backlog means planning the next step from
  the charter, not stopping.
- `ceiling` is the gateway's hard limit, and `night` replaces some of its
  limits during those hours. The weekly limit is only a backstop: it counts
  the user's use too, so with a 0.75 share it has to sit above 0.75.
- The four numbers (`weekly_share`, the day and night 5-hour limits, the
  weekly limit) can also be changed from the Lab tab or with `bin/lab limits
  five_hour=40 ...` (percent). Either one saves them in this config.json,
  copies it into the VM, and labd hands them to the gateway in
  `usage.json`, which it re-reads without a restart. Hours stay here.

To see what the agents deploy, turn on the lab's preview in the main Podman
machine once: `bin/wb lab-preview on`. Then `https://lab-<name>.boopernet.dev`
goes, behind Access, through `wb-preview-router` to the `wb-lab-preview`
sidecar. The sidecar checks your login and passes the request to the lab's
ingress (`host.containers.internal:8480`) with its Host header. No `infra`
change is needed: the `*.boopernet.dev` route and Access app already cover it.

One of them can be shared with friends. It needs its own Access application
(infra has one for `lab-tabletop`), its AUD stored with `bin/wb secret
lab-shared-aud`, and `bin/wb lab-preview on --shared tabletop`. There the
sidecar accepts whoever that application lets in; every other `lab-` host
still takes only your login. Run `on` without `--shared` to stop sharing.

## Running it

| Command | What it does |
| --- | --- |
| `bin/lab start` | Starts the gateway and the heartbeat (`lab-tick.timer`) |
| `bin/lab stop` | **Kill switch:** stops the runs, the heartbeat and the gateway, so nothing gets out and no model calls are made. Deployed services keep running, without network. |
| `bin/lab status` | The VM, gateway, lock, ceiling and runs |
| `bin/lab limits [KEY=PERCENT ...]` | Shows or changes the usage limits; no gateway restart |
| `bin/lab note -m TEXT` | A note every run reads with the charter. `--clear` removes it; no flag opens `$EDITOR`. |
| `bin/lab run` | One run now, on the default model |
| `bin/lab run --tier light --issue BooperLab/tabletop#20` | One run on a tier's model, working on that issue |
| `bin/lab attach` | An interactive Claude session in the lab, with the same walls |
| `bin/lab logs [RUN]` | Finished runs, or one run's transcript |
| `bin/lab unlock` | Clears the gateway's kill-switch lock (repeated refusals or leaks) |
| `bin/lab check` / `probe` | The VM's walls / the gateway and runs, any time |
| `bin/lab library [add FILE \| remove NAME \| push]` | Reference files for the runs (see "The library") |
| `bin/lab scan [--clear]` | Looks for the library's text in BooperLab now; `--clear` forgets the findings |

Every tick (`labd.py tick`, as root) saves finished runs' output to
`/var/lib/lab/runs`, where agents can't change it. It then starts a run if
the lab isn't stopped or locked, hasn't hit the usage ceiling lately, and
fewer than `max_runs` are running.

## Watching it

The control plane's **Lab** tab (workbench.boopernet.dev, `#/lab`) shows:
- the lab's state and usage against its share
- the runs going now, with their logs
- finished runs with their summaries
- BooperLab's recent issues and PRs
- what's deployed
- the library, and anything the leak scanner found
- the walls the gateway enforced

It also has Start and Stop.

The control plane can't reach the lab VM, and nothing in the lab can reach
the control plane. `bin/lab sync` bridges them from the Mac, as a LaunchAgent
that runs every minute (`bin/lab sync --install`):
- It copies `labd export` (status), run logs (`labd runlog`) and BooperLab's
  GitHub activity (the user's `gh`) to `$WB_HOME/lab`.
- It carries out the start/stop requests the tab leaves in
  `$WB_HOME/lab/requests`. Nothing else is accepted.

The LaunchAgent runs this checkout's `bin/lab`.

## Models and tiers

`model` is the default: runs that choose their own work, and the weekend
summary, use it. `tiers` are the models the lab may choose from, by name.
Only you set them; leave `tiers` out and every run uses `model`.

- Runs label the issues they plan with a tier (`tier:light` and so on).
- A run can end its final message with `NEXT: <tier> <org>/<repo>#<n>`. labd
  reads that line when it collects the run, and the next run then works on
  that issue on that tier's model. A tier that isn't in `tiers`, or an issue
  outside the org, is ignored. A pending hand-off also skips the idle
  back-off: the last run said what comes next.
- Inside a run, the agent can also give parts of the work to subagents on a
  tier's model, such as many similar content files from a schema.
- The pace and the ceiling are the same for every model. A cheaper model
  draws less of the share, so the same allowance lasts more runs.
- The Lab tab shows each run's model and tier, the pending hand-off, and the
  tiers. Change `model` or `tiers` in `config.json` and run `bin/lab deploy`.

## The library

Reference files from the user, such as rulebooks, that runs can read but never
change.

```sh
bin/lab library add ~/Downloads/SRD_CC_v5.2.1.pdf --open CC-BY-4.0 --title "SRD 5.2.1"
bin/lab library add ~/Documents/phb-2024.pdf --title "Player's Handbook (2024)"
```

- **Where it lives.** The original is `$LAB_HOME/library` on the Mac. The VM
  copy, `/var/lib/lab-library`, is root's and readable by `lab`. Runs mount it
  read-only at `/library`, and the agents' own containers mount it from the
  VM path. `bin/lab library push` rebuilds the VM copy, for example after
  `lab destroy` and `create`.
- **Text.** PDFs get a text copy, `NAME.txt`, made with `pdftotext`
  (`brew install poppler`). A scan without OCR has no text: the runs can't
  read it, and the scanner can't check for it.
- **Prompt.** When the library has files, every run's prompt lists them and
  says that files not marked open are the user's own copies: their text never
  goes into a repo, issue, PR, comment, commit message or log.
- **The leak scanner** (`bin/lab scan`, hourly from `bin/lab sync`). It
  fingerprints the non-open files' text as runs of 12 words, minus the open
  files' runs (the SRD copies much of the books, and the lab may publish it).
  It then checks what's new in BooperLab:
  - every commit on every ref, including pull request refs, from mirrors in
    `$LAB_HOME/scan`
  - issues, PRs, comments and review comments

  Three matching runs (about 14 words in a row) count as a finding. Findings
  show in the Lab tab until `bin/lab scan --clear`. A library change checks
  everything again. Not checked: releases, wikis, discussions and the
  deployed apps. The scanner only detects: the repos are private, so a
  finding is an untidy situation to clean up, not a publication.

## Walls

| Wall | How |
| --- | --- |
| No Mac files | Created with `--mount-none`. Lima ignores `mounts: []` and shares the Mac home folder otherwise, so never create the VM with `limactl` directly. |
| No ports on the Mac | Every port forward is ignored, except the ingress: guest `127.0.0.1:8480` → Mac `127.0.0.1:8480`. The preview router reaches it at `host.containers.internal:8480`. |
| Egress | nftables table `labwall`: `lab` may open new connections only to the gateway on `127.0.0.1:3128`. The rule matches the *original* destination, because Podman forwards the port first. It covers IPv4, IPv6, the Mac and DNS. Every `lab` container gets the gateway at its own `127.0.0.1:3128` (pasta `-T`). |
| Wall loads first | `lab`'s systemd manager requires `nftables.service`. |
| DNS | `systemd-resolved` and its sockets are masked: any user could reach its socket and look names up through it. |
| Gateway | `lab-gw` in root's Podman, in its own user namespace (`--userns=auto`). `WB_LAB_ORG`: GitHub denylist (`gateway/lab_guard.py`). `WB_USAGE_CEILING`: model requests refused at the lab's share (`gateway/usage_ceiling.py`); `WB_USAGE_FILE` changes those limits while it runs. Runs get placeholders, never credentials. |
| No privileges | `lab` isn't in `wheel` and can't read other homes. |

Run containers have SELinux labels off (`label=disable`) so the agent can use
`lab`'s Podman socket. A label would only separate the agent from the engine
it controls anyway; the walls above are the VM's.

`provision.sh` loads only the `labwall` table. Never restart
`nftables.service`: that flushes every table, including Podman's own.
