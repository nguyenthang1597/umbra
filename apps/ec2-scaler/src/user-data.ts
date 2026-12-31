export interface UserDataParams {
  gatewayUrl: string;
  registrationToken: string;
  runnerName: string;
  customLabels?: string[];
  registryMirror?: string;
  dockerMtu?: number;
  jobCpus?: number;
  jobMemoryMb?: number;
  jobPidsLimit?: number;
  dindImage?: string;
}

const escapeTomlString = (value: string): string =>
  `"${value
    .replaceAll("\\", String.raw`\\`)
    .replaceAll('"', String.raw`\"`)
    .replaceAll("\n", String.raw`\n`)
    .replaceAll("\r", String.raw`\r`)
    .replaceAll("\t", String.raw`\t`)}"`;

/** Renders the `/etc/umbra/config.toml` file written on instance boot. */
export const renderAgentConfigToml = (params: UserDataParams): string => {
  const lines = [
    `gateway_url = ${escapeTomlString(params.gatewayUrl)}`,
    `registration_token = ${escapeTomlString(params.registrationToken)}`,
    `name = ${escapeTomlString(params.runnerName)}`,
    "once = true",
  ];

  const labels = params.customLabels ?? [];
  if (labels.length > 0) {
    lines.push(
      `labels = [${labels.map((label) => escapeTomlString(label)).join(", ")}]`,
    );
  }
  if (params.registryMirror) {
    lines.push(`registry_mirror = ${escapeTomlString(params.registryMirror)}`);
  }
  if (params.dockerMtu !== undefined) {
    lines.push(`mtu = ${params.dockerMtu}`);
  }
  if (params.jobCpus !== undefined) {
    lines.push(`job_cpus = ${params.jobCpus}`);
  }
  if (params.jobMemoryMb !== undefined) {
    lines.push(`job_memory_mb = ${params.jobMemoryMb}`);
  }
  if (params.jobPidsLimit !== undefined) {
    lines.push(`job_pids_limit = ${params.jobPidsLimit}`);
  }
  if (params.dindImage) {
    lines.push(`dind_image = ${escapeTomlString(params.dindImage)}`);
  }

  return `${lines.join("\n")}\n`;
};

/**
 * Renders the EC2 cloud-init User Data script that writes a 0600 config.toml
 * with the single-use registration token and launches `ci-agent --once`.
 */
export const renderUserData = (params: UserDataParams): string => {
  const toml = renderAgentConfigToml(params);
  return [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    "umask 077",
    "",
    "install -d -m 0750 /etc/umbra",
    "cat > /etc/umbra/config.toml <<'UMBRA_CONFIG_EOF'",
    toml.trimEnd(),
    "UMBRA_CONFIG_EOF",
    "chmod 0600 /etc/umbra/config.toml",
    "if id -u umbra >/dev/null 2>&1; then",
    "  chown umbra:umbra /etc/umbra/config.toml",
    "fi",
    "",
    "systemctl start umbra-instance-store.service || true",
    "systemctl start docker.service",
    "systemctl start umbra-docker-firewall.service",
    "systemctl start --no-block umbra-ci-agent-ephemeral.service",
    "",
  ].join("\n");
};

/** Encodes a User Data script as Base64 for EC2 `RunInstances`. */
export const encodeUserData = (script: string): string =>
  Buffer.from(script, "utf8").toString("base64");
