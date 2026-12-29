#!/bin/bash
# Sets up the lab VM. Runs as root inside it, through `bin/lab provision`, and
# is safe to run again. Everything here is the Mac side's: the agents only
# ever get the unprivileged `lab` user.
#
#   lab user     rootless Podman for agent runs and the services they deploy
#   labwall      nftables: `lab` may open new connections only to the lab
#                gateway on loopback. Replies to inbound connections (the
#                ingress) are allowed.
#   DNS          no systemd-resolved, whose socket any user can reach. Names
#                resolve over plain DNS, which labwall blocks for `lab`.
set -euo pipefail

LAB_USER=lab
GATEWAY_PORT="${LAB_GATEWAY_PORT:-3128}"
SUBID_START=1100000000
SUBID_COUNT=65536

if [ "$(id -u)" -ne 0 ]; then
  echo "provision.sh must run as root" >&2
  exit 1
fi

dnf -y -q install podman nftables python3 >/dev/null

# --- DNS -------------------------------------------------------------------
# Lima's resolver, the upstream that systemd-resolved used.
upstream="${LAB_DNS:-192.168.5.2}"
mkdir -p /etc/NetworkManager/conf.d
cat >/etc/NetworkManager/conf.d/90-lab-dns.conf <<'EOF'
[main]
dns=none
rc-manager=unmanaged
EOF
resolved_units="systemd-resolved.service systemd-resolved-varlink.socket
  systemd-resolved-monitor.socket"
# shellcheck disable=SC2086
systemctl disable --now $resolved_units >/dev/null 2>&1 || true
# Masked, sockets too, so nothing can start it again on demand.
# shellcheck disable=SC2086
systemctl mask $resolved_units >/dev/null 2>&1
rm -rf /run/systemd/resolve
rm -f /etc/resolv.conf
printf 'nameserver %s\noptions edns0\n' "$upstream" >/etc/resolv.conf
systemctl reload NetworkManager >/dev/null 2>&1 || true

# --- lab user ----------------------------------------------------------------
if ! id "$LAB_USER" >/dev/null 2>&1; then
  # Lima gives its own user about a billion subordinate IDs, which uses up the
  # default range, so `lab` gets an explicit one above it.
  useradd -m -s /bin/bash -K SUB_UID_COUNT=0 -K SUB_GID_COUNT=0 "$LAB_USER"
fi
for f in /etc/subuid /etc/subgid; do
  grep -q "^$LAB_USER:" "$f" || echo "$LAB_USER:$SUBID_START:$SUBID_COUNT" >>"$f"
done
# For root's containers with --userns=auto (the gateway), above lab's range.
id containers >/dev/null 2>&1 || useradd -r -M -s /sbin/nologin \
  -K SUB_UID_COUNT=0 -K SUB_GID_COUNT=0 containers
for f in /etc/subuid /etc/subgid; do
  grep -q "^containers:" "$f" || echo "containers:1200000000:1000000" >>"$f"
done
# No sudo, no admin groups, and other users' homes closed to it.
gpasswd -d "$LAB_USER" wheel >/dev/null 2>&1 || true
rm -f "/etc/sudoers.d/$LAB_USER"
for home in /home/*; do
  [ "$home" = "/home/$LAB_USER" ] || chmod 700 "$home"
done
lab_uid="$(id -u "$LAB_USER")"

# --- labwall -------------------------------------------------------------------
mkdir -p /etc/nftables
cat >/etc/nftables/labwall.nft <<EOF
# Written by provision.sh. Replaced on every run.
table inet labwall
delete table inet labwall
table inet labwall {
  chain out {
    type filter hook output priority filter; policy accept;
    meta skuid != $lab_uid accept
    ct state established,related accept
    # By the original destination: root's Podman forwards the port to the
    # gateway container before this chain sees the packet.
    ct original ip daddr 127.0.0.1 ct original proto-dst $GATEWAY_PORT meta l4proto tcp accept
    counter reject with icmpx admin-prohibited
  }
}
EOF
conf=/etc/sysconfig/nftables.conf
grep -qxF 'include "/etc/nftables/labwall.nft"' "$conf" \
  || echo 'include "/etc/nftables/labwall.nft"' >>"$conf"
# The service loads it at boot. Now, load only this table: restarting the
# service would flush every table, including Podman's (netavark's) rules.
systemctl enable nftables.service >/dev/null 2>&1
systemctl is-active -q nftables.service || systemctl start nftables.service
nft -f /etc/nftables/labwall.nft

# The lab's user services (its containers) never start without the wall: if
# nftables fails to load, `lab`'s systemd manager doesn't start either.
mkdir -p "/etc/systemd/system/user@$lab_uid.service.d"
cat >"/etc/systemd/system/user@$lab_uid.service.d/labwall.conf" <<'EOF'
[Unit]
Requires=nftables.service
After=nftables.service
EOF
systemctl daemon-reload
loginctl enable-linger "$LAB_USER"

# --- lab's Podman ---------------------------------------------------------------
# Every rootless container gets the VM's 127.0.0.1:3128 (the gateway) at its
# own 127.0.0.1:3128, so one proxy address works in runs, deployed services
# and image builds. Root's containers use netavark, which ignores this.
mkdir -p /etc/containers/containers.conf.d
cat >/etc/containers/containers.conf.d/50-lab.conf <<EOF
[network]
default_rootless_network_cmd = "pasta"
pasta_options = ["-T", "$GATEWAY_PORT"]
EOF
# lab's Podman service pulls images through the gateway (registries are on
# its allowlist; it passes them through without decrypting).
mkdir -p "/etc/systemd/user/podman.service.d"
cat >/etc/systemd/user/podman.service.d/50-lab-proxy.conf <<EOF
[Service]
Environment=HTTPS_PROXY=http://127.0.0.1:$GATEWAY_PORT HTTP_PROXY=http://127.0.0.1:$GATEWAY_PORT
Environment=NO_PROXY=localhost,127.0.0.1
EOF
# podman-restart starts the lab's deployed services (those with a restart
# policy) again after the VM restarts or crashes. Runs have none.
for _ in 1 2 3 4 5 6 7 8 9 10; do
  [ -S "/run/user/$lab_uid/bus" ] && break
  sleep 1
done
runuser -u "$LAB_USER" -- env XDG_RUNTIME_DIR="/run/user/$lab_uid" \
  DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$lab_uid/bus" \
  sh -c 'systemctl --user daemon-reload && systemctl --user enable --now podman.socket &&
    systemctl --user enable podman-restart.service' >/dev/null

# Root-owned state for the gateway and runs (labd.py).
install -d -m 0755 /etc/lab /usr/local/lib/lab
install -d -m 0700 /var/lib/lab /var/lib/lab/ca /var/lib/lab/logs /var/lib/lab/runs
install -d -m 0755 /var/lib/lab/public
# A new lab starts stopped: `bin/lab start` is the only way to switch it on.
[ -e /etc/lab/config.json ] || touch /etc/lab/stopped

echo "provisioned: lab uid $lab_uid, gateway port $GATEWAY_PORT, DNS $upstream"
