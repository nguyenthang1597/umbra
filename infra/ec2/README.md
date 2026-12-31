# EC2 Fleet & Host Hardening (`infra/ec2`)

Assets for running ephemeral one-shot EC2 runners (`dind-vm`), persistent hardened Linux runners (`dind-sysbox` / `dind-rootless`), and macOS runners.

## Contents

- `iam-instance-profile.json` — Zero-permission IAM role and instance profile definition. Because privileged DinD jobs on a `dind-vm` instance can reach IMDS from the host, **never** attach IAM policies to this role.
- `launch-template.json` — EC2 Launch Template enforcing IMDSv2 (`HttpTokens: required`, `HttpPutResponseHopLimit: 1`), `InstanceInitiatedShutdownBehavior: terminate`, encrypted `gp3` root EBS, and the zero-permission instance profile.
- `firewall/docker-user.sh` — Idempotent `DOCKER-USER` iptables/ip6tables rules blocking job subnets from `169.254.0.0/16`, RFC1918/CGNAT, and IPv6 IMDS/ULA ranges while allowing DNS and the configured registry mirror.
- `scripts/setup-xfs-pquota.sh` — Formats and mounts EC2 NVMe instance store volumes with XFS `pquota` at `/var/lib/docker` and writes `/etc/docker/daemon.json` with `overlay2.size` limits.
- `systemd/` — Linux `systemd` units for instance-store mounting, `DOCKER-USER` firewall, persistent `ci-agent`, and ephemeral one-shot `ci-agent --once`.
- `launchd/io.umbra.ci-agent.plist` — macOS `launchd` service definition.

## Pre-Baked AMI Checklist

1. Install Docker Engine, `xfsprogs`, `iptables`, and `mdadm` (optional for multi-NVMe RAID0).
2. Create the `umbra` service user (`useradd --system --create-home --home-dir /var/lib/umbra --groups docker umbra`).
3. Install the compiled Go binary to `/usr/local/bin/ci-agent`.
4. Install helper scripts (`chmod 0755`):
   - `infra/ec2/scripts/setup-xfs-pquota.sh` → `/usr/local/lib/umbra/setup-xfs-pquota.sh`
   - `infra/ec2/firewall/docker-user.sh` → `/usr/local/lib/umbra/docker-user.sh`
5. Install `systemd` units to `/etc/systemd/system/` and enable:
   - `umbra-instance-store.service`
   - `docker.service`
   - `umbra-docker-firewall.service`
   - Do **not** enable `umbra-ci-agent-ephemeral.service` at boot; EC2 User Data writes `/etc/umbra/config.toml` and starts it once ready.
6. Pre-pull the pinned DinD, clone, and helper container images so cold boot stays under 30 seconds.

## AWS Setup

```bash
# 1. Create the zero-permission role & instance profile
aws iam create-role \
  --role-name umbra-ci-runner-no-permissions \
  --assume-role-policy-document "$(jq -c .AssumeRolePolicyDocument infra/ec2/iam-instance-profile.json)"
aws iam create-instance-profile --instance-profile-name umbra-ci-runner-no-permissions
aws iam add-role-to-instance-profile \
  --instance-profile-name umbra-ci-runner-no-permissions \
  --role-name umbra-ci-runner-no-permissions

# 2. Create the Launch Template (after replacing ImageId in launch-template.json)
aws ec2 create-launch-template --cli-input-json file://infra/ec2/launch-template.json
```

## macOS Runner Installation

```bash
sudo mkdir -p /usr/local/etc/umbra /usr/local/var/lib/umbra /usr/local/var/log/umbra
sudo cp ci-agent /usr/local/bin/ci-agent
sudo cp infra/ec2/launchd/io.umbra.ci-agent.plist /Library/LaunchDaemons/io.umbra.ci-agent.plist
sudo launchctl bootstrap system /Library/LaunchDaemons/io.umbra.ci-agent.plist
```
