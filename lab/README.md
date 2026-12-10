# Autonomous lab VM

The VM for the autonomous lab, where agents decide everything themselves
(plan: `docs/autonomous-lab-plan.md` in BooperNet/docs). This is build step 2:
the VM and its walls. The gateway, heartbeat and routing come later.

It's a [Lima](https://lima-vm.io) VM (Fedora, `vz`) with its own kernel, next
to the Podman machine. Agents only ever get the unprivileged `lab` user and
its rootless Podman. Root, the firewall and DNS belong to the Mac side.

```sh
brew install lima
bin/lab create     # create, provision and run the wall checks
bin/lab check      # the wall checks again, any time; exits 1 if a wall is open
bin/lab provision  # run lab/provision.sh again after changing it
bin/lab up | down | status
bin/lab destroy    # asks for the VM's name first
```

## Walls set up here

| Wall | How |
| --- | --- |
| No Mac files | Created with `--mount-none`. Lima ignores `mounts: []` and shares the Mac home folder otherwise, so never create it with `limactl` directly. |
| No ports on the Mac | Every port forward is ignored, except the ingress: guest `127.0.0.1:8480` → Mac `127.0.0.1:8480`. The preview router will reach it through `host.containers.internal:8480`. |
| Egress | nftables table `labwall`: the `lab` user may open new connections only to the gateway on `127.0.0.1:3128`. This covers IPv4, IPv6, the Mac (`host.lima.internal`) and DNS. Replies to inbound connections (the ingress) are allowed. |
| Wall loads first | `lab`'s systemd manager requires `nftables.service`, so its containers don't start if the wall fails to load. |
| DNS | `systemd-resolved` and its sockets are masked, because any user can reach its socket and look up names through it. `/etc/resolv.conf` points at Lima's resolver. |
| No privileges | `lab` isn't in `wheel` and can't read other homes. |

`provision.sh` loads only the `labwall` table. Never restart
`nftables.service`: that flushes every table, including Podman's own.

`lab check` tests each wall from inside, as `lab` and from a rootless
container, with root as a control. It passed on 2026-12-11, also after a
reboot.
