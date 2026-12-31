import { deriveRunnerLabels } from "@libs/ci";
import { z } from "zod";

const parseBoolean = z.preprocess((value) => {
  if (typeof value === "boolean") {
    return value;
  }
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "true" || normalized === "1") {
      return true;
    }
    if (normalized === "false" || normalized === "0") {
      return false;
    }
  }
  return value;
}, z.boolean());

const parseCsv = (raw: string | undefined): string[] =>
  (raw ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);

const optionalNonEmpty = z.preprocess(
  (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
  z.string().min(1).optional(),
);

const optionalNumber = (schema: z.ZodNumber) =>
  z.preprocess(
    (value) => (value === undefined || value === "" ? undefined : Number(value)),
    schema.optional(),
  );

const ScalerEnvSchema = z.object({
  AWS_REGION: z.string().min(1),
  DATABASE_URL: z.url(),
  EC2_AMI_ID: z.string().regex(/^ami-[0-9a-f]+$/i, "Must be a valid AMI ID"),
  EC2_ARCH: z.enum(["amd64", "arm64"]).default("amd64"),
  EC2_BOOT_TIMEOUT_SECONDS: z.coerce.number().int().min(30).default(300),
  EC2_CUSTOM_LABELS: z.string().optional(),
  EC2_DIND_IMAGE: optionalNonEmpty,
  EC2_DOCKER_MTU: optionalNumber(z.number().int().min(576).max(9000)),
  EC2_FLEET_NAME: z
    .string()
    .regex(/^[a-z0-9][a-z0-9._-]{0,63}$/i)
    .default("default"),
  EC2_GATEWAY_URL: z.url({ protocol: /^https?$/ }),
  EC2_IDLE_COOLDOWN_SECONDS: z.coerce.number().int().min(0).default(120),
  EC2_INSTANCE_PROFILE_NAME: optionalNonEmpty,
  EC2_INSTANCE_TYPE: z.string().min(1).default("c7i.xlarge"),
  EC2_JOB_CPUS: optionalNumber(z.number().positive()),
  EC2_JOB_MEMORY_MB: optionalNumber(z.number().int().min(128)),
  EC2_JOB_PIDS_LIMIT: optionalNumber(z.number().int().min(32)),
  EC2_LAUNCH_TEMPLATE_ID: z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    z
      .string()
      .regex(/^lt-[0-9a-f]+$/i, "Must be a valid launch template ID")
      .optional(),
  ),
  EC2_LAUNCH_TEMPLATE_VERSION: z.string().min(1).default("$Latest"),
  EC2_MAX_FLEET_SIZE: z.coerce.number().int().min(1).default(20),
  EC2_MAX_LAUNCH_PER_TICK: z.coerce.number().int().min(1).default(5),
  EC2_METRICS_PORT: optionalNumber(z.number().int().min(1).max(65_535)),
  EC2_POLL_INTERVAL_SECONDS: z.coerce.number().int().min(1).default(10),
  EC2_PREFER_SPOT: parseBoolean.default(true),
  EC2_REGISTRATION_TOKEN_TTL_SECONDS: z.coerce.number().int().min(60).default(900),
  EC2_REGISTRY_MIRROR: z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    z.url({ protocol: /^https?$/ }).optional(),
  ),
  EC2_SECURITY_GROUP_IDS: z.string().optional(),
  EC2_SUBNET_IDS: z.string().optional(),
  ENV: z.enum(["development", "production", "staging"]).default("development"),
});

export interface ScalerConfig {
  amiId: string;
  arch: "amd64" | "arm64";
  awsRegion: string;
  bootTimeoutSeconds: number;
  customLabels: string[];
  databaseUrl: string;
  dindImage?: string;
  dockerMtu?: number;
  env: "development" | "production" | "staging";
  fleetName: string;
  gatewayUrl: string;
  idleCooldownSeconds: number;
  instanceProfileName?: string;
  instanceType: string;
  jobCpus?: number;
  jobMemoryMb?: number;
  jobPidsLimit?: number;
  launchTemplateId?: string;
  launchTemplateVersion: string;
  maxFleetSize: number;
  maxLaunchPerTick: number;
  metricsPort?: number;
  pollIntervalSeconds: number;
  preferSpot: boolean;
  registrationTokenTtlSeconds: number;
  registryMirror?: string;
  runnerLabels: string[];
  securityGroupIds: string[];
  subnetIds: string[];
}

/** Validates EC2 scaler environment variables and derives canonical runner labels. */
export const parseScalerConfig = (
  env: Record<string, string | undefined>,
): ScalerConfig => {
  const parsed = ScalerEnvSchema.parse(env);
  const customLabels = parseCsv(parsed.EC2_CUSTOM_LABELS);
  const derived = deriveRunnerLabels({
    arch: parsed.EC2_ARCH,
    customLabels,
    isOneShot: true,
    isolationTier: "dind-vm",
    os: "linux",
    provider: "ec2",
  });
  if (!derived.ok) {
    throw new Error(`Invalid EC2 runner labels: ${derived.error}`);
  }

  return {
    amiId: parsed.EC2_AMI_ID,
    arch: parsed.EC2_ARCH,
    awsRegion: parsed.AWS_REGION,
    bootTimeoutSeconds: parsed.EC2_BOOT_TIMEOUT_SECONDS,
    customLabels,
    databaseUrl: parsed.DATABASE_URL,
    dindImage: parsed.EC2_DIND_IMAGE,
    dockerMtu: parsed.EC2_DOCKER_MTU,
    env: parsed.ENV,
    fleetName: parsed.EC2_FLEET_NAME,
    gatewayUrl: parsed.EC2_GATEWAY_URL.replace(/\/$/, ""),
    idleCooldownSeconds: parsed.EC2_IDLE_COOLDOWN_SECONDS,
    instanceProfileName: parsed.EC2_INSTANCE_PROFILE_NAME,
    instanceType: parsed.EC2_INSTANCE_TYPE,
    jobCpus: parsed.EC2_JOB_CPUS,
    jobMemoryMb: parsed.EC2_JOB_MEMORY_MB,
    jobPidsLimit: parsed.EC2_JOB_PIDS_LIMIT,
    launchTemplateId: parsed.EC2_LAUNCH_TEMPLATE_ID,
    launchTemplateVersion: parsed.EC2_LAUNCH_TEMPLATE_VERSION,
    maxFleetSize: parsed.EC2_MAX_FLEET_SIZE,
    maxLaunchPerTick: parsed.EC2_MAX_LAUNCH_PER_TICK,
    metricsPort: parsed.EC2_METRICS_PORT,
    pollIntervalSeconds: parsed.EC2_POLL_INTERVAL_SECONDS,
    preferSpot: parsed.EC2_PREFER_SPOT,
    registrationTokenTtlSeconds: parsed.EC2_REGISTRATION_TOKEN_TTL_SECONDS,
    registryMirror: parsed.EC2_REGISTRY_MIRROR?.replace(/\/$/, ""),
    runnerLabels: derived.labels,
    securityGroupIds: parseCsv(parsed.EC2_SECURITY_GROUP_IDS),
    subnetIds: parseCsv(parsed.EC2_SUBNET_IDS),
  };
};
