#!/usr/bin/env bash
# Runs `claude remote-control` in server mode and restarts it if it exits.
# Waits until a claude.ai login exists instead of failing in a tight loop.
set -uo pipefail

dir="${WORKBENCH_DIR:-/workspace/trial}"
name="${WORKBENCH_NAME:-workbench}"
creds="$HOME/.claude/.credentials.json"

container="${WB_CONTAINER:-workbench}"

# Clone the workbench's repos next to each other in /workspace (first one is
# served). Retries until it works, e.g. while the gateway is still starting.
for r in ${WB_REPOS:-}; do
  target="/workspace/${r#*/}"
  until [ -d "$target/.git" ]; do
    rm -rf "$target.partial"
    git clone --quiet "https://github.com/$r.git" "$target.partial" \
      && mv "$target.partial" "$target" && break
    echo "clone of $r failed; retrying in 30s"
    sleep 30
  done
done

# --spawn worktree needs a git repo. Seed an empty one for the trial if the
# directory has nothing yet; clone a real repo there to replace it.
if [ ! -d "$dir/.git" ]; then
  mkdir -p "$dir"
  git -C "$dir" init -q -b main
  git -C "$dir" -c user.name=workbench -c user.email=workbench@localhost \
    commit -q --allow-empty -m "Seed trial repo"
fi

while true; do
  if [ ! -s "$creds" ]; then
    echo "No claude.ai login yet. From the host, run:"
    echo "  podman exec -it -w $dir $container claude"
    echo "then /login, accept the trust prompt, and quit. Rechecking every 15s."
    while [ ! -s "$creds" ]; do sleep 15; done
  fi

  cd "$dir"
  claude remote-control --spawn worktree --name "$name"
  echo "claude remote-control exited ($?); restarting in 15s"
  sleep 15
done
