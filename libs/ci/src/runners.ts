import {
  artifacts,
  jobAttempts,
  jobDependencies,
  jobs,
  organizationLimits,
  pipelines,
  projects,
  runnerRegistrationTokens,
  runners,
  scmInstallations,
  secrets,
} from "@libs/database/schema";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  or,
  sql,
} from "drizzle-orm";
import { randomBytes } from "node:crypto";

import { fullNameOf, type Scm } from "./scm";
import { decryptSecret, type Keyring } from "./secrets";
import { hashToken } from "./tokens";
import { type Database, holdsLease, type Job, type Lease } from "./transitions";

export type RunnerProvider = (typeof runners.$inferSelect)["provider"];
export type IsolationTier = (typeof runners.$inferSelect)["isolationTier"];
export type RunnerScope = (typeof runners.$inferSelect)["scope"];

const SUPPORTED_OS = new Set(["linux", "darwin"]);
const SUPPORTED_ARCH = new Set(["amd64", "arm64"]);
const SUPPORTED_PROVIDERS = new Set<RunnerProvider>(["local", "vps", "ec2"]);
const SUPPORTED_TIERS = new Set<IsolationTier>([
  "dind-vm",
  "dind-sysbox",
  "dind-rootless",
]);
const RESERVED_PREFIXES = ["os:", "arch:", "provider:", "isolation:"];
const CUSTOM_LABEL = /^[a-z0-9][a-z0-9._:-]{0,63}$/;
const MAX_CUSTOM_LABELS = 32;
const MAX_RUNNER_NAME = 100;
const MAX_ARTIFACT_NAME = 255;

export interface DeriveLabelsInput {
  os: string;
  arch: string;
  provider: RunnerProvider;
  isolationTier: IsolationTier;
  isOneShot: boolean;
  customLabels?: string[];
}

/** Validates host capabilities and derives the canonical runner label set. */
export const deriveRunnerLabels = (
  input: DeriveLabelsInput,
): { ok: true; labels: string[] } | { ok: false; error: string } => {
  if (!SUPPORTED_OS.has(input.os)) {
    return { error: `Unsupported OS: ${input.os}`, ok: false };
  }
  if (!SUPPORTED_ARCH.has(input.arch)) {
    return { error: `Unsupported architecture: ${input.arch}`, ok: false };
  }
  if (!SUPPORTED_PROVIDERS.has(input.provider)) {
    return { error: `Unsupported provider: ${input.provider}`, ok: false };
  }
  if (!SUPPORTED_TIERS.has(input.isolationTier)) {
    return {
      error: `Unsupported isolation tier: ${input.isolationTier}`,
      ok: false,
    };
  }
  if (
    input.isolationTier === "dind-vm" &&
    (!input.isOneShot || input.provider !== "ec2")
  ) {
    return {
      error: "dind-vm requires a one-shot EC2 runner",
      ok: false,
    };
  }

  const custom = input.customLabels ?? [];
  if (custom.length > MAX_CUSTOM_LABELS) {
    return {
      error: `At most ${MAX_CUSTOM_LABELS} custom labels are allowed`,
      ok: false,
    };
  }
  for (const label of custom) {
    if (!CUSTOM_LABEL.test(label)) {
      return { error: `Invalid label: ${label}`, ok: false };
    }
    if (RESERVED_PREFIXES.some((prefix) => label.startsWith(prefix))) {
      return {
        error: `Reserved label prefix is not allowed: ${label}`,
        ok: false,
      };
    }
  }

  const labels = [
    ...new Set([
      `os:${input.os}`,
      `arch:${input.arch}`,
      `provider:${input.provider}`,
      `isolation:${input.isolationTier}`,
      ...custom,
    ]),
  ].toSorted();
  return { labels, ok: true };
};

export interface RegisterRunnerInput extends DeriveLabelsInput {
  registrationToken: string;
  name: string;
}

export type RegisterRunnerResult =
  | {
      ok: true;
      runner: typeof runners.$inferSelect;
      token: string;
    }
  | {
      ok: false;
      reason: "invalid_token" | "invalid_capabilities";
      error: string;
    };

/** Atomically exchanges a single-use registration token for a runner identity. */
export const registerRunner = (
  db: Database,
  input: RegisterRunnerInput,
): Promise<RegisterRunnerResult> => {
  const name = input.name.trim();
  if (name.length === 0 || name.length > MAX_RUNNER_NAME) {
    return Promise.resolve({
      error: `Runner name must be between 1 and ${MAX_RUNNER_NAME} characters`,
      ok: false,
      reason: "invalid_capabilities",
    });
  }
  const derived = deriveRunnerLabels(input);
  if (!derived.ok) {
    return Promise.resolve({
      error: derived.error,
      ok: false,
      reason: "invalid_capabilities",
    });
  }

  return db.transaction(async (tx) => {
    const [reg] = await tx
      .update(runnerRegistrationTokens)
      .set({ usedAt: sql`now()` })
      .where(
        and(
          eq(
            runnerRegistrationTokens.tokenHash,
            hashToken(input.registrationToken),
          ),
          isNull(runnerRegistrationTokens.usedAt),
          gt(runnerRegistrationTokens.expiresAt, sql`now()`),
        ),
      )
      .returning();
    if (!reg) {
      return {
        error: "Registration token is invalid, used, or expired",
        ok: false,
        reason: "invalid_token",
      };
    }

    const token = `umbra_run_${randomBytes(32).toString("base64url")}`;
    const [runner] = await tx
      .insert(runners)
      .values({
        isOneShot: input.isOneShot,
        isolationTier: input.isolationTier,
        labels: derived.labels,
        lastHeartbeatAt: sql`now()`,
        name,
        organizationId: reg.organizationId,
        provider: input.provider,
        scope: reg.scope,
        status: "ONLINE",
        tokenHash: hashToken(token),
      })
      .returning();

    return { ok: true, runner: runner!, token };
  });
};

/** Looks up an active (non-revoked) runner by its bearer token. */
export const authenticateRunner = async (db: Database, token: string) => {
  if (!token) {
    return null;
  }
  const [runner] = await db
    .select()
    .from(runners)
    .where(
      and(eq(runners.tokenHash, hashToken(token)), isNull(runners.revokedAt)),
    );
  return runner ?? null;
};

/** True once a one-shot runner has already claimed its single attempt. */
export const isOneShotExhausted = async (db: Database, runnerId: string) =>
  (await db.$count(jobAttempts, eq(jobAttempts.runnerId, runnerId))) > 0;

/** Records a runner heartbeat timestamp without touching job leases. */
export const touchRunnerHeartbeat = async (db: Database, runnerId: string) => {
  const [updated] = await db
    .update(runners)
    .set({
      lastHeartbeatAt: sql`now()`,
      status: "ONLINE",
      updatedAt: sql`now()`,
    })
    .where(and(eq(runners.id, runnerId), isNull(runners.revokedAt)))
    .returning({ id: runners.id });
  return Boolean(updated);
};

/** Marks a runner OFFLINE immediately on graceful shutdown. */
export const markRunnerOffline = async (db: Database, runnerId: string) => {
  const [updated] = await db
    .update(runners)
    .set({
      status: "OFFLINE",
      updatedAt: sql`now()`,
    })
    .where(and(eq(runners.id, runnerId), isNull(runners.revokedAt)))
    .returning({ id: runners.id });
  return Boolean(updated);
};

export const DEFAULT_RUNNER_STALE_SECONDS = 60;

const staleRunnerCondition = (staleSeconds: number) =>
  or(
    isNull(runners.lastHeartbeatAt),
    sql`${runners.lastHeartbeatAt} < now() - make_interval(secs => ${staleSeconds})`,
  );

/** Marks non-revoked ONLINE runners whose heartbeat has gone stale as OFFLINE. */
export const sweepStaleRunners = async (
  db: Database,
  staleSeconds = DEFAULT_RUNNER_STALE_SECONDS,
) => {
  const updated = await db
    .update(runners)
    .set({
      status: "OFFLINE",
      updatedAt: sql`now()`,
    })
    .where(
      and(
        eq(runners.status, "ONLINE"),
        isNull(runners.revokedAt),
        staleRunnerCondition(staleSeconds),
      ),
    )
    .returning({ id: runners.id });
  return updated.length;
};

const publicRunnerColumns = {
  createdAt: runners.createdAt,
  id: runners.id,
  isOneShot: runners.isOneShot,
  isolationTier: runners.isolationTier,
  labels: runners.labels,
  lastHeartbeatAt: runners.lastHeartbeatAt,
  name: runners.name,
  organizationId: runners.organizationId,
  provider: runners.provider,
  revokedAt: runners.revokedAt,
  scope: runners.scope,
  status: runners.status,
  updatedAt: runners.updatedAt,
};

export type RunnerScopeFilter =
  | { scope: "organization"; organizationId: string }
  | { scope: "global" };

const matchingRunnerScope = (filter: RunnerScopeFilter) =>
  filter.scope === "global"
    ? and(eq(runners.scope, "global"), isNull(runners.organizationId))
    : and(
        eq(runners.scope, "organization"),
        eq(runners.organizationId, filter.organizationId),
      );

export const listRunners = (
  db: Database,
  filter: RunnerScopeFilter,
  staleSeconds = DEFAULT_RUNNER_STALE_SECONDS,
) =>
  db
    .select({
      ...publicRunnerColumns,
      status: sql<(typeof runners.$inferSelect)["status"]>`CASE
        WHEN ${runners.status} = 'ONLINE' AND (${runners.lastHeartbeatAt} IS NULL OR ${runners.lastHeartbeatAt} < now() - make_interval(secs => ${staleSeconds}))
        THEN 'OFFLINE'::runner_status
        ELSE ${runners.status}
      END`,
    })
    .from(runners)
    .where(matchingRunnerScope(filter))
    .orderBy(desc(runners.createdAt));

export const revokeRunner = async (
  db: Database,
  runnerId: string,
  filter: RunnerScopeFilter,
) => {
  const [revoked] = await db
    .update(runners)
    .set({
      revokedAt: sql`coalesce(${runners.revokedAt}, now())`,
      status: "OFFLINE",
      updatedAt: sql`now()`,
    })
    .where(and(eq(runners.id, runnerId), matchingRunnerScope(filter)))
    .returning(publicRunnerColumns);
  return revoked ?? null;
};

/** Loads project info, limits, decrypted secrets (trusted only), and clone token for a claimed job. */
export const loadJobPayload = async (
  db: Database,
  input: {
    job: Job;
    pipeline: typeof pipelines.$inferSelect;
    keyring: Keyring;
    scm?: Scm;
  },
) => {
  const { job, pipeline, keyring, scm } = input;
  const [context] = await db
    .select({
      defaultBranch: projects.defaultBranch,
      installationId: scmInstallations.installationId,
      maxArtifactBytes: organizationLimits.maxArtifactBytes,
      maxLogBytes: organizationLimits.maxLogBytes,
      repoUrl: projects.repoUrl,
      repositoryId: projects.repositoryId,
    })
    .from(projects)
    .innerJoin(
      organizationLimits,
      eq(organizationLimits.organizationId, projects.organizationId),
    )
    .leftJoin(
      scmInstallations,
      eq(scmInstallations.id, projects.scmInstallationId),
    )
    .where(
      and(
        eq(projects.id, pipeline.projectId),
        eq(projects.organizationId, pipeline.organizationId),
      ),
    );
  if (!context) {
    throw new Error(`Project ${pipeline.projectId} not found for claimed job`);
  }

  const secretValues: Record<string, string> = {};
  if (pipeline.trust === "trusted" && job.spec.secrets.length > 0) {
    const rows = await db
      .select()
      .from(secrets)
      .where(
        and(
          eq(secrets.organizationId, pipeline.organizationId),
          eq(secrets.projectId, pipeline.projectId),
          inArray(secrets.key, job.spec.secrets),
        ),
      );
    for (const row of rows) {
      secretValues[row.key] = decryptSecret(
        row,
        {
          key: row.key,
          organizationId: pipeline.organizationId,
          projectId: pipeline.projectId,
        },
        keyring,
      );
    }
  }

  let scmToken = "";
  if (
    scm?.createCloneToken &&
    context.installationId !== null &&
    context.repositoryId !== null
  ) {
    scmToken = await scm.createCloneToken({
      fullName: fullNameOf(context.repoUrl),
      installationId: context.installationId,
      repositoryId: context.repositoryId,
    });
  }

  return {
    defaultBranch: context.defaultBranch,
    maxArtifactBytes: context.maxArtifactBytes,
    maxLogBytes: context.maxLogBytes,
    repoUrl: context.repoUrl,
    scmToken,
    secrets: secretValues,
  };
};

/** Verifies active lease ownership and returns tenant/limit metadata for log writes. */
export const verifyLeaseForWrite = async (db: Database, lease: Lease) => {
  const [row] = await db
    .select({
      cancelRequestedAt: jobs.cancelRequestedAt,
      maxArtifactBytes: organizationLimits.maxArtifactBytes,
      maxLogBytes: organizationLimits.maxLogBytes,
      organizationId: jobs.organizationId,
      projectId: pipelines.projectId,
    })
    .from(jobs)
    .innerJoin(pipelines, eq(pipelines.id, jobs.pipelineId))
    .innerJoin(
      organizationLimits,
      eq(organizationLimits.organizationId, jobs.organizationId),
    )
    .where(holdsLease(lease));
  return row ?? null;
};

/** Rejects path traversal, absolute paths, and control characters in artifact names. */
export const validateArtifactName = (name: string): string | null => {
  if (
    name.length === 0 ||
    name.length > MAX_ARTIFACT_NAME ||
    name.startsWith("/") ||
    name.includes("\\") ||
    // oxlint-disable-next-line no-control-regex
    /[\u0000-\u001F\u007F]/.test(name)
  ) {
    return "Invalid artifact name";
  }
  const segments = name.split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) {
    return "Artifact name must be a clean relative path";
  }
  return null;
};

export type CreateArtifactResult =
  | { ok: true; artifact: typeof artifacts.$inferSelect }
  | {
      ok: false;
      reason: "invalid_name" | "invalid_size" | "stale_lease" | "quota_exceeded" | "conflict";
      error: string;
    };

/** Reserves an artifact record under the active lease, enforcing organization byte quotas. */
export const createArtifactRecord = (
  db: Database,
  lease: Lease,
  input: { name: string; sizeBytes: number },
): Promise<CreateArtifactResult> => {
  const nameError = validateArtifactName(input.name);
  if (nameError) {
    return Promise.resolve({
      error: nameError,
      ok: false,
      reason: "invalid_name",
    });
  }
  if (!Number.isSafeInteger(input.sizeBytes) || input.sizeBytes < 0) {
    return Promise.resolve({
      error: "Artifact size must be a non-negative integer",
      ok: false,
      reason: "invalid_size",
    });
  }

  return db.transaction(async (tx) => {
    const [job] = await tx
      .select({
        organizationId: jobs.organizationId,
        pipelineId: jobs.pipelineId,
      })
      .from(jobs)
      .where(holdsLease(lease))
      .for("update");
    if (!job) {
      return {
        error: "Lease is no longer valid",
        ok: false,
        reason: "stale_lease",
      };
    }

    const [existing] = await tx
      .select()
      .from(artifacts)
      .where(
        and(
          eq(artifacts.jobId, lease.jobId),
          eq(artifacts.attempt, lease.attempt),
          eq(artifacts.name, input.name),
        ),
      );
    if (existing) {
      if (existing.sizeBytes === input.sizeBytes) {
        return { artifact: existing, ok: true };
      }
      return {
        error: "An artifact with this name already exists with a different size",
        ok: false,
        reason: "conflict",
      };
    }

    const [meta] = await tx
      .select({
        maxArtifactBytes: organizationLimits.maxArtifactBytes,
        projectId: pipelines.projectId,
      })
      .from(pipelines)
      .innerJoin(
        organizationLimits,
        eq(organizationLimits.organizationId, pipelines.organizationId),
      )
      .where(eq(pipelines.id, job.pipelineId));

    const [usage] = await tx
      .select({
        total: sql<number>`coalesce(sum(${artifacts.sizeBytes}), 0)::bigint`,
      })
      .from(artifacts)
      .where(
        and(
          eq(artifacts.jobId, lease.jobId),
          eq(artifacts.attempt, lease.attempt),
        ),
      );
    const used = Number(usage?.total ?? 0);
    if (used + input.sizeBytes > meta!.maxArtifactBytes) {
      return {
        error: "Artifact exceeds organization size limit",
        ok: false,
        reason: "quota_exceeded",
      };
    }

    const objectKey = `${job.organizationId}/${meta!.projectId}/artifacts/${lease.jobId}/${lease.attempt}/${input.name}`;
    const [created] = await tx
      .insert(artifacts)
      .values({
        attempt: lease.attempt,
        jobId: lease.jobId,
        name: input.name,
        objectKey,
        organizationId: job.organizationId,
        sizeBytes: input.sizeBytes,
      })
      .returning();

    return { artifact: created!, ok: true };
  });
};

export const recordAttemptLogUri = async (
  db: Database,
  input: { jobId: string; attempt: number; logUri: string },
) => {
  await db
    .update(jobAttempts)
    .set({ logUri: input.logUri })
    .where(
      and(
        eq(jobAttempts.jobId, input.jobId),
        eq(jobAttempts.attempt, input.attempt),
        isNull(jobAttempts.logUri),
      ),
    );
};

export const findAttemptsNeedingArchive = (db: Database, limit = 50) =>
  db
    .select({
      attempt: jobAttempts.attempt,
      jobId: jobAttempts.jobId,
      organizationId: jobAttempts.organizationId,
      projectId: pipelines.projectId,
    })
    .from(jobAttempts)
    .innerJoin(jobs, eq(jobs.id, jobAttempts.jobId))
    .innerJoin(pipelines, eq(pipelines.id, jobs.pipelineId))
    .where(and(isNotNull(jobAttempts.finishedAt), isNull(jobAttempts.logUri)))
    .limit(limit);

export interface UpstreamArtifact {
  jobName: string;
  name: string;
  objectKey: string;
  sizeBytes: number;
}

/**
 * Loads artifacts from direct upstream `needs:` jobs' latest attempts so a
 * downstream job can download them into `/workspace`.
 */
export const loadUpstreamArtifacts = (
  db: Database,
  input: {
    downloadArtifacts?: boolean | string[];
    jobId: string;
    organizationId: string;
    pipelineId: string;
  },
): Promise<UpstreamArtifact[]> => {
  if (input.downloadArtifacts === false) {
    return Promise.resolve([]);
  }
  const filterNames = Array.isArray(input.downloadArtifacts)
    ? input.downloadArtifacts
    : undefined;
  if (filterNames && filterNames.length === 0) {
    return Promise.resolve([]);
  }

  const conditions = [
    eq(jobDependencies.organizationId, input.organizationId),
    eq(jobDependencies.pipelineId, input.pipelineId),
    eq(jobDependencies.jobId, input.jobId),
    eq(jobs.organizationId, input.organizationId),
    eq(jobs.pipelineId, input.pipelineId),
  ];
  if (filterNames) {
    conditions.push(inArray(jobs.name, filterNames));
  }

  return db
    .select({
      jobName: jobs.name,
      name: artifacts.name,
      objectKey: artifacts.objectKey,
      sizeBytes: artifacts.sizeBytes,
    })
    .from(jobDependencies)
    .innerJoin(jobs, eq(jobs.id, jobDependencies.dependsOnJobId))
    .innerJoin(
      artifacts,
      and(
        eq(artifacts.organizationId, input.organizationId),
        eq(artifacts.jobId, jobs.id),
        eq(artifacts.attempt, jobs.attempt),
      ),
    )
    .where(and(...conditions))
    .orderBy(asc(jobs.name), asc(artifacts.name));
};
