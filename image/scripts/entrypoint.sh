#!/usr/bin/env bash
# Workbench entrypoint.
#   WORKBENCH_MODE=rc   (default) keep `claude remote-control` running under tmux
#   WORKBENCH_MODE=run  run the given command once (run-issue.sh, egress-test.sh)
set -euo pipefail

# Behind the egress gateway: trust its CA in addition to the system roots.
# The SSL_CERT_FILE etc. variables are set by `wb` and point at this file.
if [ -s /etc/workbench/gateway-ca.pem ]; then
  mkdir -p /tmp/wb
  cat /etc/ssl/certs/ca-certificates.crt /etc/workbench/gateway-ca.pem > /tmp/wb/ca-bundle.pem
fi

# git identity, and the credential helper that hands git the GitHub
# placeholder (the gateway swaps in a real token). Home is a volume, so this
# is idempotent rather than baked into the image.
if [ -n "${GH_TOKEN:-}" ]; then
  git config --global credential.https://github.com.helper workbench
fi
git config --global user.name "${WB_GIT_NAME:-workbench}"
git config --global user.email "${WB_GIT_EMAIL:-workbench@localhost}"
git config --global init.defaultBranch main

if [ "${WORKBENCH_MODE}" = run ]; then
  exec "$@"
fi

tmux new-session -d -s rc -c "${WORKBENCH_DIR%/*}" /usr/local/bin/rc-loop.sh

# Stay in the foreground while the tmux server lives; exit (and let the
# restart policy act) if it dies.
while tmux has-session -t rc 2>/dev/null; do
  sleep 30
done
echo "tmux session ended" >&2
exit 1
