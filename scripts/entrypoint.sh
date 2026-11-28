#!/usr/bin/env bash
# Keep a tmux session named "rc" running the Remote Control server loop.
# Attach with: podman exec -it workbench tmux attach -t rc
set -euo pipefail

tmux new-session -d -s rc -c "${WORKBENCH_DIR%/*}" /usr/local/bin/rc-loop.sh

# Stay in the foreground while the tmux server lives; exit (and let the
# restart policy act) if it dies.
while tmux has-session -t rc 2>/dev/null; do
  sleep 30
done
echo "tmux session ended" >&2
exit 1
