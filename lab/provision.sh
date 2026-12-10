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
    oifname "lo" ip daddr 127.0.0.1 tcp dport $GATEWAY_PORT accept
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

echo "provisioned: lab uid $lab_uid, gateway port $GATEWAY_PORT, DNS $upstream"
