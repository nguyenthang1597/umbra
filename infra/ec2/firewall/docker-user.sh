#!/usr/bin/env bash
# Applies DOCKER-USER firewall rules on Linux runner hosts.
# Blocks container job subnets from reaching AWS IMDS (169.254.0.0/16) and
# private/RFC1918/CGNAT ranges, while allowing:
#   - established/related return traffic
#   - intra-bridge traffic within a single job network (L2)
#   - configured DNS resolvers (UDP/TCP 53)
#   - configured registry mirror endpoint(s)
#
# Optional configuration via /etc/umbra/firewall.env or environment variables:
#   UMBRA_REGISTRY_MIRROR_CIDRS  Comma-separated CIDRs/IPs (e.g. "10.0.1.50/32")
#   UMBRA_REGISTRY_MIRROR_PORT   TCP port for registry mirror (default: 5000)
#   UMBRA_DNS_SERVERS            Comma-separated resolver IPs (defaults to /etc/resolv.conf)
#   UMBRA_ALLOW_PRIVATE_CIDRS    Optional extra allowed CIDRs (comma-separated)
set -euo pipefail

if [[ -f /etc/umbra/firewall.env ]]; then
  # shellcheck disable=SC1091
  source /etc/umbra/firewall.env
fi

CHAIN="UMBRA-JOB-EGRESS"
MIRROR_PORT="${UMBRA_REGISTRY_MIRROR_PORT:-5000}"

split_csv() {
  local raw="${1:-}"
  local IFS=','
  for item in ${raw}; do
    item="${item#"${item%%[![:space:]]*}"}"
    item="${item%"${item##*[![:space:]]}"}"
    if [[ -n "${item}" ]]; then
      printf '%s\n' "${item}"
    fi
  done
}

discover_dns_servers() {
  if [[ -n "${UMBRA_DNS_SERVERS:-}" ]]; then
    split_csv "${UMBRA_DNS_SERVERS}"
    return
  fi
  if [[ -r /etc/resolv.conf ]]; then
    awk '/^nameserver[[:space:]]+/ { print $2 }' /etc/resolv.conf | grep -E '^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$' | grep -v '^127\.' || true
  fi
}

apply_ipv4() {
  iptables -w -N DOCKER-USER 2>/dev/null || true
  iptables -w -N "${CHAIN}" 2>/dev/null || true
  iptables -w -F "${CHAIN}"

  # Ensure DOCKER-USER jumps to UMBRA-JOB-EGRESS for Docker bridge traffic.
  while iptables -w -C DOCKER-USER -i docker0 -j "${CHAIN}" 2>/dev/null; do
    iptables -w -D DOCKER-USER -i docker0 -j "${CHAIN}"
  done
  while iptables -w -C DOCKER-USER -i br-+ -j "${CHAIN}" 2>/dev/null; do
    iptables -w -D DOCKER-USER -i br-+ -j "${CHAIN}"
  done

  iptables -w -I DOCKER-USER 1 -i br-+ -j "${CHAIN}"
  iptables -w -I DOCKER-USER 1 -i docker0 -j "${CHAIN}"

  # 1. Always permit established/related return packets.
  iptables -w -A "${CHAIN}" -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN

  # 2. Permit traffic to the configured pull-through registry mirror.
  while IFS= read -r cidr; do
    iptables -w -A "${CHAIN}" -d "${cidr}" -p tcp --dport "${MIRROR_PORT}" -j RETURN
  done < <(split_csv "${UMBRA_REGISTRY_MIRROR_CIDRS:-}")

  # 3. Permit DNS lookups to host-configured resolvers (port 53 only).
  while IFS= read -r dns_ip; do
    iptables -w -A "${CHAIN}" -d "${dns_ip}/32" -p udp --dport 53 -j RETURN
    iptables -w -A "${CHAIN}" -d "${dns_ip}/32" -p tcp --dport 53 -j RETURN
  done < <(discover_dns_servers)

  # 4. Permit any explicitly allowlisted private CIDRs (if configured by ops).
  while IFS= read -r cidr; do
    iptables -w -A "${CHAIN}" -d "${cidr}" -j RETURN
  done < <(split_csv "${UMBRA_ALLOW_PRIVATE_CIDRS:-}")

  # 5. Block link-local / EC2 IMDS and all private/CGNAT address space.
  # Note: DinD and step containers on the same job-{id}-net communicate at L2
  # on the same bridge and do not traverse FORWARD to another interface.
  iptables -w -A "${CHAIN}" -d 169.254.0.0/16 -j DROP
  iptables -w -A "${CHAIN}" -d 10.0.0.0/8 -j DROP
  iptables -w -A "${CHAIN}" -d 172.16.0.0/12 -j DROP
  iptables -w -A "${CHAIN}" -d 192.168.0.0/16 -j DROP
  iptables -w -A "${CHAIN}" -d 100.64.0.0/10 -j DROP

  # 6. Public egress is allowed (gateway HTTPS, S3, GitHub, container registries).
  iptables -w -A "${CHAIN}" -j RETURN
}

apply_ipv6() {
  if ! command -v ip6tables >/dev/null 2>&1; then
    return
  fi
  if ! ip6tables -w -L DOCKER-USER >/dev/null 2>&1; then
    ip6tables -w -N DOCKER-USER 2>/dev/null || return 0
  fi
  ip6tables -w -N "${CHAIN}" 2>/dev/null || true
  ip6tables -w -F "${CHAIN}"

  while ip6tables -w -C DOCKER-USER -i docker0 -j "${CHAIN}" 2>/dev/null; do
    ip6tables -w -D DOCKER-USER -i docker0 -j "${CHAIN}"
  done
  while ip6tables -w -C DOCKER-USER -i br-+ -j "${CHAIN}" 2>/dev/null; do
    ip6tables -w -D DOCKER-USER -i br-+ -j "${CHAIN}"
  done

  ip6tables -w -I DOCKER-USER 1 -i br-+ -j "${CHAIN}"
  ip6tables -w -I DOCKER-USER 1 -i docker0 -j "${CHAIN}"

  ip6tables -w -A "${CHAIN}" -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
  # Block EC2 IPv6 IMDS, link-local, and unique local addresses (ULA).
  ip6tables -w -A "${CHAIN}" -d fd00:ec2::254/128 -j DROP
  ip6tables -w -A "${CHAIN}" -d fe80::/10 -j DROP
  ip6tables -w -A "${CHAIN}" -d fc00::/7 -j DROP
  ip6tables -w -A "${CHAIN}" -j RETURN
}

apply_ipv4
apply_ipv6
echo "umbra DOCKER-USER firewall rules applied"
