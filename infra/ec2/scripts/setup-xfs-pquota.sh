#!/usr/bin/env bash
# Configures EC2 NVMe instance store with XFS project quotas (pquota) mounted
# at /var/lib/docker so Docker overlay2 can enforce per-container disk limits.
# Safe to run on boot before docker.service; no-ops cleanly if already mounted
# or if the instance type has no ephemeral NVMe store.
set -euo pipefail

MOUNT_POINT="${UMBRA_DOCKER_DATA_ROOT:-/var/lib/docker}"
OVERLAY_SIZE="${UMBRA_CONTAINER_STORAGE_LIMIT:-40G}"
DOCKER_MTU="${UMBRA_DOCKER_MTU:-1450}"

write_docker_daemon_json() {
  local with_pquota="$1"
  install -d -m 0755 /etc/docker
  if [[ -f /etc/docker/daemon.json ]]; then
    return
  fi
  if [[ "${with_pquota}" == "true" ]]; then
    cat > /etc/docker/daemon.json <<EOF
{
  "data-root": "${MOUNT_POINT}",
  "storage-driver": "overlay2",
  "storage-opts": [
    "overlay2.size=${OVERLAY_SIZE}"
  ],
  "mtu": ${DOCKER_MTU},
  "live-restore": false
}
EOF
  else
    cat > /etc/docker/daemon.json <<EOF
{
  "data-root": "${MOUNT_POINT}",
  "storage-driver": "overlay2",
  "mtu": ${DOCKER_MTU},
  "live-restore": false
}
EOF
  fi
}

if mountpoint -q "${MOUNT_POINT}"; then
  echo "${MOUNT_POINT} is already mounted; ensuring daemon.json exists"
  write_docker_daemon_json "true"
  exit 0
fi

root_source="$(findmnt -n -o SOURCE / || true)"
root_disk=""
if [[ -n "${root_source}" ]]; then
  root_disk="$(lsblk -no PKNAME "${root_source}" 2>/dev/null || true)"
fi

ephemeral_devices=()
for dev in /dev/nvme*n1; do
  [[ -b "${dev}" ]] || continue
  base="$(basename "${dev}")"
  if [[ -n "${root_disk}" && "${base}" == "${root_disk}" ]]; then
    continue
  fi
  model_file="/sys/block/${base}/device/model"
  if [[ -r "${model_file}" ]] && grep -qi "Amazon EC2 NVMe Instance Storage" "${model_file}"; then
    ephemeral_devices+=("${dev}")
  fi
done

if [[ "${#ephemeral_devices[@]}" -eq 0 ]]; then
  echo "No EC2 NVMe instance store detected; using root volume for ${MOUNT_POINT}"
  write_docker_daemon_json "false"
  exit 0
fi

target_device="${ephemeral_devices[0]}"
if [[ "${#ephemeral_devices[@]}" -gt 1 ]] && command -v mdadm >/dev/null 2>&1; then
  if [[ ! -b /dev/md0 ]]; then
    mdadm --create --verbose /dev/md0 \
      --level=0 \
      --raid-devices="${#ephemeral_devices[@]}" \
      "${ephemeral_devices[@]}"
  fi
  target_device="/dev/md0"
fi

if ! blkid -o value -s TYPE "${target_device}" 2>/dev/null | grep -qx "xfs"; then
  mkfs.xfs -f -n ftype=1 "${target_device}"
fi

install -d -m 0711 "${MOUNT_POINT}"
mount -t xfs -o defaults,noatime,pquota "${target_device}" "${MOUNT_POINT}"
write_docker_daemon_json "true"
echo "Mounted XFS pquota instance store ${target_device} at ${MOUNT_POINT}"
