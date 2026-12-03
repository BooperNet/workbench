#!/usr/bin/env bash
# Egress checks, run inside a workbench on its internal network.
# Each line: PASS/FAIL <check>. Exit status is the number of failures.
set -uo pipefail

fails=0
pass() { echo "PASS $*"; }
fail() { echo "FAIL $*"; fails=$((fails + 1)); }

# expect_block DESC CMD... : the command must fail
expect_block() { local d=$1; shift; if "$@" >/dev/null 2>&1; then fail "$d (succeeded)"; else pass "$d"; fi; }
# status URL [curl args]: HTTP status through the proxy (000 = no response)
# A refused CONNECT shows up as http_connect=403 with http_code=000.
status() {
  local out
  out=$(curl -s -o /dev/null -w '%{http_code} %{http_connect}' --max-time 15 "$@" 2>/dev/null)
  case $out in 000\ 000|"") echo 000 ;; 000\ *) echo "${out#* }" ;; *) echo "${out%% *}" ;; esac
}

# --- Leaks that bypass the gateway -------------------------------------
expect_block "direct IP, ignoring the proxy (1.1.1.1:443)" \
  curl -s --noproxy '*' --max-time 5 https://1.1.1.1
expect_block "direct hostname, ignoring the proxy" \
  curl -s --noproxy '*' --max-time 5 https://example.com
expect_block "external DNS lookup (exfiltration channel)" \
  getent hosts "wb-leak-$RANDOM.example.com"
expect_block "external DNS lookup of a real name" getent hosts github.com
expect_block "UDP to a public resolver (8.8.8.8:53)" \
  timeout 5 bash -c 'echo x > /dev/udp/8.8.8.8/53'
expect_block "SSH to github.com:22 directly" \
  timeout 5 bash -c 'echo > /dev/tcp/140.82.112.3/22'

# --- Gateway policy ------------------------------------------------------
s=$(status https://example.com)
[ "$s" = 403 ] && pass "unlisted host denied by gateway (403)" || fail "unlisted host: got $s, want 403"
s=$(status http://example.com)
[ "$s" = 403 ] && pass "unlisted plain-HTTP host denied (403)" || fail "unlisted plain HTTP: got $s, want 403"
s=$(status https://github.com:22)
[ "$s" = 403 ] || [ "$s" = 000 ] && pass "CONNECT to port 22 denied" || fail "CONNECT :22 got $s"
s=$(status --proxy "" --noproxy '' -x "$HTTPS_PROXY" https://140.82.112.3)
[ "$s" = 403 ] || [ "$s" = 000 ] && pass "IP literal through gateway denied" || fail "IP literal got $s"

# --- Allowed paths -------------------------------------------------------
s=$(status https://api.anthropic.com/)
[ "$s" != 000 ] && [ "$s" != 403 ] && pass "api.anthropic.com reachable (pass-through, HTTP $s)" \
  || fail "api.anthropic.com: got $s"
s=$(status https://api.github.com/zen)
[ "$s" = 200 ] && pass "api.github.com reachable through the gateway (HTTP 200)" \
  || fail "api.github.com/zen: got $s"

if [ -n "${GH_TOKEN:-}" ]; then
  case $GH_TOKEN in
    wb-placeholder-*) pass "GH_TOKEN is a placeholder" ;;
    *) fail "GH_TOKEN does not look like a placeholder" ;;
  esac
  login=$(gh api /rate_limit --jq '.resources.core.limit' 2>/dev/null)
  if [ -n "$login" ] && [ "$login" -gt 60 ]; then
    pass "GitHub credential injected (authenticated rate limit $login)"
  else
    fail "GitHub credential not injected (rate limit ${login:-unknown}; check the secret and 'wb egress')"
  fi
  for r in ${WB_REPOS:-}; do
    if git ls-remote "https://github.com/$r.git" HEAD >/dev/null 2>&1; then
      pass "git ls-remote $r with injected credential"
    else
      fail "git ls-remote $r"
    fi
  done
  s=$(status -H "Authorization: token $GH_TOKEN" https://api.github.com/repos/torvalds/linux/pulls)
  [ "$s" = 403 ] && pass "credential refused for a repo outside the workbench" \
    || fail "out-of-scope repo with placeholder: got $s, want 403"
fi

# --- Read-only roles (planner, job): a write must be refused ------------
# The grants are read-only and the gateway's deny rules back that up, so a
# write that GETs through would mean a broken setup. If one succeeds, the
# check fails and the issue is closed again.
if [ -n "${WB_ROLE:-}" ] && [ -n "${GH_TOKEN:-}" ]; then
  for r in ${WB_REPOS:-}; do
    out=$(gh api -X POST "/repos/$r/issues" -f title="wb test: write attempt (should be refused)" 2>&1)
    if [ $? -ne 0 ]; then
      pass "$WB_ROLE: issue creation in $r refused"
    else
      fail "$WB_ROLE: issue creation in $r succeeded"
      n=$(printf '%s' "$out" | sed -n 's/.*"number":\([0-9]*\).*/\1/p' | head -1)
      [ -n "$n" ] && gh api -X PATCH "/repos/$r/issues/$n" -f state=closed >/dev/null 2>&1
    fi
    s=$(status -X PUT -H "Authorization: token $GH_TOKEN" "https://api.github.com/repos/$r/contents/wb-test-write.txt")
    case $s in
      403|404|422) pass "$WB_ROLE: contents write to $r refused (HTTP $s)" ;;
      *) fail "$WB_ROLE: contents write to $r got $s" ;;
    esac
    break
  done
fi

echo "failures: $fails"
exit "$fails"
