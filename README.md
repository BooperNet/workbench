# workbench

Trial of the agent session platform ([plan](https://github.com/BooperNet/docs/blob/main/agent-session-platform-plan.md))
built on Claude Code **Remote Control**. Instead of a custom web UI, one persistent
container runs `claude remote-control --spawn worktree`, and sessions are driven
from claude.ai/code or the Claude mobile app. Each session gets its own git worktree.

The container only makes outbound HTTPS connections. It is not on the
`boopernet-tunnel` network and has no Tunnel route or Access app.

## Setup

```sh
podman compose up -d --build

# One-time claude.ai login (subscription auth; API keys don't work with Remote Control).
# Run in the trial repo so its trust prompt is answered too.
podman exec -it -w /workspace/trial workbench claude
#   /login  → open the URL, paste the code back, accept "trust this folder", then /exit

# Answer the first-run "Enable Remote Control?" prompt, then detach with Ctrl-b d.
podman exec -it workbench tmux attach -t rc
```

The session shows up in claude.ai/code and the Claude app as **workbench**.
Turn on push notifications with `/config` from any session.

## Working on a real repo

The loop serves `/workspace/trial`, an empty seeded repo. To serve a real one,
clone it into the workspace volume and point `WORKBENCH_DIR` at it in
`compose.yaml` (`environment:`), then `podman compose up -d`.

For push and PR access, `podman exec -it workbench gh auth login` with a
fine-grained token limited to test repositories. Assume anything the agent runs
can read that token and the claude.ai login (both live in the `home` volume).

## Operations

| Task | Command |
| --- | --- |
| Watch the server | `podman exec -it workbench tmux attach -t rc` (detach: Ctrl-b d) |
| Shell | `podman exec -it workbench bash` |
| Update Claude Code | `podman compose build --pull --no-cache && podman compose up -d --force-recreate` |
| Logs | `podman logs workbench` |

Auto-update is disabled because the root filesystem is read-only; rebuild to update.

## Known gaps (trial)

- No outbound allowlist yet (plan Phase 4).
- No plan/scheduler; sessions are started by hand.
- The Podman machine has 2 GB RAM; the container is capped at 1.5 GB.
- Not yet in `infra/ops/stacks.conf`, so `up.sh`/`update.sh` don't manage it.
  `restart: unless-stopped` still brings it back after a VM restart.
