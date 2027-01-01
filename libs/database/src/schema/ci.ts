// oxlint-disable max-lines
import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";

import { timestamps, uuidV7 } from "../columns";
import { organization, user } from "./auth";

export const jobStatus = pgEnum("job_status", [
  "PENDING",
  "QUEUED",
  "RUNNING",
  "SUCCEEDED",
  "FAILED",
  "CANCELED",
  "TIMED_OUT",
  "SKIPPED",
]);
export const pipelineStatus = pgEnum("pipeline_status", [
  "PENDING",
  "RUNNING",
  "SUCCEEDED",
  "FAILED",
  "CANCELED",
]);
export const triggerType = pgEnum("trigger_type", [
  "manual",
  "push",
  "pull_request",
]);
export const trustLevel = pgEnum("trust_level", ["trusted", "untrusted"]);
export const runnerScope = pgEnum("runner_scope", ["organization", "global"]);
export const runnerProvider = pgEnum("runner_provider", [
  "local",
  "ec2",
  "vps",
]);
export const isolationTier = pgEnum("isolation_tier", [
  "dind-vm",
  "dind-sysbox",
  "dind-rootless",
]);
export const runnerStatus = pgEnum("runner_status", [
  "ONLINE",
  "OFFLINE",
  "DRAINING",
]);
export const notificationChannelKind = pgEnum("notification_channel_kind", [
  "webhook",
  "slack",
  "discord",
]);
export const notificationDeliveryStatus = pgEnum(
  "notification_delivery_status",
  ["PENDING", "DELIVERED", "FAILED"],
);

export type StepCondition = "on_success" | "on_failure" | "always";

export interface JobServiceSpec {
  name: string;
  image: string;
  env?: Record<string, string>;
  command?: string[];
  ports?: number[];
}

export interface JobCacheSpec {
  key: string;
  paths: string[];
  restoreKeys?: string[];
}

export interface JobSpec {
  steps: {
    name: string;
    image: string;
    run: string;
    env?: Record<string, string>;
    workdir?: string;
    when?: StepCondition;
  }[];
  services?: JobServiceSpec[];
  caches?: JobCacheSpec[];
  downloadArtifacts?: boolean | string[];
  secrets: string[];
  artifactPaths: string[];
}

const at = (name: string) => timestamp(name, { withTimezone: true });

const organizationId = () =>
  text("organization_id")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" });

export const organizationLimits = pgTable(
  "organization_limits",
  {
    allowGlobalFleet: boolean("allow_global_fleet").default(false).notNull(),
    maxArtifactBytes: bigint("max_artifact_bytes", { mode: "number" })
      .default(1_073_741_824)
      .notNull(),
    maxCacheBytes: bigint("max_cache_bytes", { mode: "number" })
      .default(5_368_709_120)
      .notNull(),
    maxConcurrentJobs: integer("max_concurrent_jobs").default(10).notNull(),
    maxJobTimeoutSeconds: integer("max_job_timeout_seconds")
      .default(3600)
      .notNull(),
    maxLogBytes: bigint("max_log_bytes", { mode: "number" })
      .default(104_857_600)
      .notNull(),
    organizationId: organizationId().primaryKey(),
    ...timestamps,
  },
  (table) => [
    check(
      "organization_limits_positive",
      sql`${table.maxConcurrentJobs} >= 0 AND ${table.maxJobTimeoutSeconds} > 0 AND ${table.maxArtifactBytes} >= 0 AND ${table.maxCacheBytes} >= 0 AND ${table.maxLogBytes} >= 0`,
    ),
  ],
);

export const scmInstallations = pgTable(
  "scm_installations",
  {
    accountLogin: text("account_login").notNull(),
    createdAt: at("created_at").defaultNow().notNull(),
    id: uuidV7("id").primaryKey(),
    installationId: bigint("installation_id", { mode: "number" }).notNull(),
    organizationId: organizationId(),
    suspendedAt: at("suspended_at"),
  },
  (table) => [
    unique("scm_installations_tenant_key").on(table.organizationId, table.id),
    unique("scm_installations_org_installation_key").on(
      table.organizationId,
      table.installationId,
    ),
    index("scm_installations_installation_idx").on(table.installationId),
  ],
);

export const projects = pgTable(
  "projects",
  {
    defaultBranch: text("default_branch").default("main").notNull(),
    id: uuidV7("id").primaryKey(),
    name: text("name").notNull(),
    organizationId: organizationId(),
    repoUrl: text("repo_url").notNull(),
    repositoryId: bigint("repository_id", { mode: "number" }),
    scmInstallationId: uuid("scm_installation_id"),
    ...timestamps,
  },
  (table) => [
    unique("projects_tenant_key").on(table.organizationId, table.id),
    unique("projects_name_key").on(table.organizationId, table.name),
    foreignKey({
      columns: [table.organizationId, table.scmInstallationId],
      foreignColumns: [scmInstallations.organizationId, scmInstallations.id],
      name: "projects_installation_fk",
    }),
    index("projects_org_created_idx").on(table.organizationId, table.createdAt),
    index("projects_repository_idx").on(table.repositoryId),
  ],
);

export const pipelines = pgTable(
  "pipelines",
  {
    checkRunId: bigint("check_run_id", { mode: "number" }),
    commitSha: text("commit_sha").notNull(),
    concurrencyGroup: text("concurrency_group"),
    createdAt: at("created_at").defaultNow().notNull(),
    error: text("error"),
    finishedAt: at("finished_at"),
    id: uuidV7("id").primaryKey(),
    organizationId: organizationId(),
    projectId: uuid("project_id").notNull(),
    pullRequestNumber: integer("pull_request_number"),
    ref: text("ref").notNull(),
    // Also the claim that stops two reporters sending at once.
    reportAfter: at("report_after"),
    reportAttempts: integer("report_attempts").default(0).notNull(),
    reportedStatus: pipelineStatus("reported_status"),
    status: pipelineStatus("status").default("PENDING").notNull(),
    triggerType: triggerType("trigger_type").notNull(),
    triggeredByUserId: text("triggered_by_user_id").references(() => user.id, {
      onDelete: "set null",
    }),
    // Fail closed: a caller that forgets to decide gets no secrets.
    trust: trustLevel("trust").default("untrusted").notNull(),
  },
  (table) => [
    unique("pipelines_tenant_key").on(table.organizationId, table.id),
    foreignKey({
      columns: [table.organizationId, table.projectId],
      foreignColumns: [projects.organizationId, projects.id],
      name: "pipelines_project_fk",
    }).onDelete("cascade"),
    index("pipelines_org_created_idx").on(
      table.organizationId,
      table.createdAt,
    ),
    index("pipelines_project_created_idx").on(table.projectId, table.createdAt),
    index("pipelines_project_concurrency_active_idx")
      .on(table.projectId, table.concurrencyGroup)
      .where(
        sql`${table.status} IN ('PENDING', 'RUNNING') AND ${table.concurrencyGroup} IS NOT NULL`,
      ),
    index("pipelines_unreported_idx")
      .on(table.createdAt)
      .where(sql`${table.reportedStatus} IS DISTINCT FROM ${table.status}`),
  ],
);

export const runners = pgTable(
  "runners",
  {
    id: uuidV7("id").primaryKey(),
    isOneShot: boolean("is_one_shot").default(false).notNull(),
    isolationTier: isolationTier("isolation_tier").notNull(),
    labels: text("labels").array().default([]).notNull(),
    lastHeartbeatAt: at("last_heartbeat_at"),
    name: text("name").notNull(),
    organizationId: text("organization_id").references(() => organization.id, {
      onDelete: "cascade",
    }),
    provider: runnerProvider("provider").notNull(),
    revokedAt: at("revoked_at"),
    scope: runnerScope("scope").notNull(),
    status: runnerStatus("status").default("OFFLINE").notNull(),
    tokenHash: text("token_hash").notNull().unique(),
    ...timestamps,
  },
  (table) => [
    check(
      "runners_scope_organization",
      sql`(${table.scope} = 'global') = (${table.organizationId} IS NULL)`,
    ),
    index("runners_org_created_idx").on(table.organizationId, table.createdAt),
  ],
);

export const runnerRegistrationTokens = pgTable(
  "runner_registration_tokens",
  {
    createdAt: at("created_at").defaultNow().notNull(),
    createdByUserId: text("created_by_user_id").references(() => user.id, {
      onDelete: "set null",
    }),
    expiresAt: at("expires_at").notNull(),
    id: uuidV7("id").primaryKey(),
    organizationId: text("organization_id").references(() => organization.id, {
      onDelete: "cascade",
    }),
    scope: runnerScope("scope").notNull(),
    tokenHash: text("token_hash").notNull().unique(),
    usedAt: at("used_at"),
  },
  (table) => [
    check(
      "runner_registration_tokens_scope_organization",
      sql`(${table.scope} = 'global') = (${table.organizationId} IS NULL)`,
    ),
  ],
);

export const jobs = pgTable(
  "jobs",
  {
    attempt: integer("attempt").default(0).notNull(),
    cancelRequestedAt: at("cancel_requested_at"),
    createdAt: at("created_at").defaultNow().notNull(),
    finishedAt: at("finished_at"),
    id: uuidV7("id").primaryKey(),
    leaseExpiresAt: at("lease_expires_at"),
    maxAttempts: integer("max_attempts").default(3).notNull(),
    name: text("name").notNull(),
    organizationId: organizationId(),
    pipelineId: uuid("pipeline_id").notNull(),
    priority: integer("priority").default(0).notNull(),
    queueTimeoutSeconds: integer("queue_timeout_seconds")
      .default(86_400)
      .notNull(),
    queuedAt: at("queued_at"),
    requiredTags: text("required_tags").array().default([]).notNull(),
    // Not tenant-constrained: global runners have no organization. The claim
    // Query is what keeps a job on an eligible runner.
    runnerId: uuid("runner_id").references(() => runners.id, {
      onDelete: "set null",
    }),
    spec: jsonb("spec").$type<JobSpec>().notNull(),
    startedAt: at("started_at"),
    status: jobStatus("status").default("PENDING").notNull(),
    timeoutSeconds: integer("timeout_seconds").default(3600).notNull(),
  },
  (table) => [
    unique("jobs_tenant_key").on(table.organizationId, table.id),
    unique("jobs_pipeline_key").on(
      table.organizationId,
      table.pipelineId,
      table.id,
    ),
    unique("jobs_name_key").on(table.pipelineId, table.name),
    foreignKey({
      columns: [table.organizationId, table.pipelineId],
      foreignColumns: [pipelines.organizationId, pipelines.id],
      name: "jobs_pipeline_fk",
    }).onDelete("cascade"),
    check(
      "jobs_attempts",
      sql`${table.attempt} >= 0 AND ${table.maxAttempts} >= 1 AND ${table.attempt} <= ${table.maxAttempts}`,
    ),
    check(
      "jobs_running_has_lease",
      sql`${table.status} <> 'RUNNING' OR ${table.leaseExpiresAt} IS NOT NULL`,
    ),
    index("jobs_claim_idx")
      .on(table.priority.desc(), table.queuedAt)
      .where(sql`${table.status} = 'QUEUED'`),
    index("jobs_lease_idx").on(table.status, table.leaseExpiresAt),
    index("jobs_org_created_idx").on(table.organizationId, table.createdAt),
    index("jobs_org_running_idx")
      .on(table.organizationId)
      .where(sql`${table.status} = 'RUNNING'`),
  ],
);

export const jobDependencies = pgTable(
  "job_dependencies",
  {
    dependsOnJobId: uuid("depends_on_job_id").notNull(),
    jobId: uuid("job_id").notNull(),
    organizationId: organizationId(),
    pipelineId: uuid("pipeline_id").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.jobId, table.dependsOnJobId] }),
    foreignKey({
      columns: [table.organizationId, table.pipelineId, table.jobId],
      foreignColumns: [jobs.organizationId, jobs.pipelineId, jobs.id],
      name: "job_dependencies_job_fk",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.organizationId, table.pipelineId, table.dependsOnJobId],
      foreignColumns: [jobs.organizationId, jobs.pipelineId, jobs.id],
      name: "job_dependencies_depends_on_fk",
    }).onDelete("cascade"),
    check(
      "job_dependencies_not_self",
      sql`${table.jobId} <> ${table.dependsOnJobId}`,
    ),
    index("job_dependencies_depends_on_idx").on(table.dependsOnJobId),
  ],
);

export const jobAttempts = pgTable(
  "job_attempts",
  {
    attempt: integer("attempt").notNull(),
    exitCode: integer("exit_code"),
    failureReason: text("failure_reason"),
    finishedAt: at("finished_at"),
    jobId: uuid("job_id").notNull(),
    logUri: text("log_uri"),
    organizationId: organizationId(),
    runnerId: uuid("runner_id").references(() => runners.id, {
      onDelete: "set null",
    }),
    startedAt: at("started_at").defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.jobId, table.attempt] }),
    unique("job_attempts_tenant_key").on(
      table.organizationId,
      table.jobId,
      table.attempt,
    ),
    foreignKey({
      columns: [table.organizationId, table.jobId],
      foreignColumns: [jobs.organizationId, jobs.id],
      name: "job_attempts_job_fk",
    }).onDelete("cascade"),
    index("job_attempts_runner_idx").on(table.runnerId),
  ],
);

export const artifacts = pgTable(
  "artifacts",
  {
    attempt: integer("attempt").notNull(),
    createdAt: at("created_at").defaultNow().notNull(),
    id: uuidV7("id").primaryKey(),
    jobId: uuid("job_id").notNull(),
    name: text("name").notNull(),
    objectKey: text("object_key").notNull().unique(),
    organizationId: organizationId(),
    sizeBytes: bigint("size_bytes", { mode: "number" }).notNull(),
  },
  (table) => [
    unique("artifacts_name_key").on(table.jobId, table.attempt, table.name),
    foreignKey({
      columns: [table.organizationId, table.jobId, table.attempt],
      foreignColumns: [
        jobAttempts.organizationId,
        jobAttempts.jobId,
        jobAttempts.attempt,
      ],
      name: "artifacts_attempt_fk",
    }).onDelete("cascade"),
    index("artifacts_org_created_idx").on(
      table.organizationId,
      table.createdAt,
    ),
  ],
);

export const secrets = pgTable(
  "secrets",
  {
    authTag: text("auth_tag").notNull(),
    ciphertext: text("ciphertext").notNull(),
    createdByUserId: text("created_by_user_id").references(() => user.id, {
      onDelete: "set null",
    }),
    id: uuidV7("id").primaryKey(),
    iv: text("iv").notNull(),
    kekVersion: integer("kek_version").notNull(),
    key: text("key").notNull(),
    organizationId: organizationId(),
    projectId: uuid("project_id").notNull(),
    wrappedDek: text("wrapped_dek").notNull(),
    ...timestamps,
  },
  (table) => [
    unique("secrets_key_key").on(table.projectId, table.key),
    foreignKey({
      columns: [table.organizationId, table.projectId],
      foreignColumns: [projects.organizationId, projects.id],
      name: "secrets_project_fk",
    }).onDelete("cascade"),
    index("secrets_org_created_idx").on(table.organizationId, table.createdAt),
  ],
);

export const webhookDeliveries = pgTable(
  "webhook_deliveries",
  {
    // The signature covers the body but not the delivery id, so both are unique.
    bodyHash: text("body_hash").notNull().unique(),
    deliveryId: text("delivery_id").primaryKey(),
    event: text("event").notNull(),
    receivedAt: at("received_at").defaultNow().notNull(),
  },
  (table) => [index("webhook_deliveries_received_idx").on(table.receivedAt)],
);

export const workspaceCaches = pgTable(
  "workspace_caches",
  {
    cacheKey: text("cache_key").notNull(),
    committedAt: at("committed_at"),
    createdAt: at("created_at").defaultNow().notNull(),
    id: uuidV7("id").primaryKey(),
    lastAccessedAt: at("last_accessed_at").defaultNow().notNull(),
    objectKey: text("object_key").notNull().unique(),
    organizationId: organizationId(),
    projectId: uuid("project_id").notNull(),
    scope: text("scope").notNull(),
    sizeBytes: bigint("size_bytes", { mode: "number" }).notNull(),
  },
  (table) => [
    unique("workspace_caches_scope_key").on(
      table.projectId,
      table.scope,
      table.cacheKey,
    ),
    foreignKey({
      columns: [table.organizationId, table.projectId],
      foreignColumns: [projects.organizationId, projects.id],
      name: "workspace_caches_project_fk",
    }).onDelete("cascade"),
    check("workspace_caches_size_positive", sql`${table.sizeBytes} >= 0`),
    index("workspace_caches_lookup_idx").on(
      table.organizationId,
      table.projectId,
      table.scope,
      table.cacheKey,
    ),
    index("workspace_caches_last_accessed_idx").on(table.lastAccessedAt),
  ],
);

export const auditLogs = pgTable(
  "audit_logs",
  {
    action: text("action").notNull(),
    actorUserId: text("actor_user_id").references(() => user.id, {
      onDelete: "set null",
    }),
    createdAt: at("created_at").defaultNow().notNull(),
    id: uuidV7("id").primaryKey(),
    ipAddress: text("ip_address"),
    metadata: jsonb("metadata").$type<Record<string, unknown>>().default({}).notNull(),
    organizationId: organizationId(),
    resourceId: text("resource_id"),
    resourceType: text("resource_type").notNull(),
  },
  (table) => [
    index("audit_logs_org_created_idx").on(table.organizationId, table.createdAt),
    index("audit_logs_org_action_created_idx").on(
      table.organizationId,
      table.action,
      table.createdAt,
    ),
  ],
);

export const notificationChannels = pgTable(
  "notification_channels",
  {
    enabled: boolean("enabled").default(true).notNull(),
    events: text("events").array().notNull(),
    id: uuidV7("id").primaryKey(),
    kind: notificationChannelKind("kind").notNull(),
    name: text("name").notNull(),
    organizationId: organizationId(),
    projectId: uuid("project_id"),
    secretAuthTag: text("secret_auth_tag"),
    secretCiphertext: text("secret_ciphertext"),
    secretIv: text("secret_iv"),
    secretKekVersion: integer("secret_kek_version"),
    secretWrappedDek: text("secret_wrapped_dek"),
    url: text("url").notNull(),
    ...timestamps,
  },
  (table) => [
    foreignKey({
      columns: [table.organizationId, table.projectId],
      foreignColumns: [projects.organizationId, projects.id],
      name: "notification_channels_project_fk",
    }).onDelete("cascade"),
    index("notification_channels_org_project_idx")
      .on(table.organizationId, table.projectId)
      .where(sql`${table.enabled} = true`),
  ],
);

export const notificationDeliveries = pgTable(
  "notification_deliveries",
  {
    attempts: integer("attempts").default(0).notNull(),
    channelId: uuid("channel_id")
      .notNull()
      .references(() => notificationChannels.id, { onDelete: "cascade" }),
    createdAt: at("created_at").defaultNow().notNull(),
    deliveredAt: at("delivered_at"),
    event: text("event").notNull(),
    id: uuidV7("id").primaryKey(),
    lastError: text("last_error"),
    lastStatusCode: integer("last_status_code"),
    nextAttemptAt: at("next_attempt_at").defaultNow().notNull(),
    organizationId: organizationId(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    pipelineId: uuid("pipeline_id").references(() => pipelines.id, {
      onDelete: "set null",
    }),
    status: notificationDeliveryStatus("status").default("PENDING").notNull(),
  },
  (table) => [
    index("notification_deliveries_pending_idx")
      .on(table.nextAttemptAt)
      .where(sql`${table.status} = 'PENDING'`),
    index("notification_deliveries_channel_created_idx").on(
      table.channelId,
      table.createdAt,
    ),
  ],
);
