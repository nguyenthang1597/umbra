CREATE TYPE "isolation_tier" AS ENUM('dind-vm', 'dind-sysbox', 'dind-rootless');--> statement-breakpoint
CREATE TYPE "job_status" AS ENUM('PENDING', 'QUEUED', 'RUNNING', 'SUCCEEDED', 'FAILED', 'CANCELED', 'TIMED_OUT', 'SKIPPED');--> statement-breakpoint
CREATE TYPE "pipeline_status" AS ENUM('PENDING', 'RUNNING', 'SUCCEEDED', 'FAILED', 'CANCELED');--> statement-breakpoint
CREATE TYPE "runner_provider" AS ENUM('local', 'ec2', 'vps');--> statement-breakpoint
CREATE TYPE "runner_scope" AS ENUM('organization', 'global');--> statement-breakpoint
CREATE TYPE "runner_status" AS ENUM('ONLINE', 'OFFLINE', 'DRAINING');--> statement-breakpoint
CREATE TYPE "trigger_type" AS ENUM('manual', 'push', 'pull_request');--> statement-breakpoint
CREATE TYPE "trust_level" AS ENUM('trusted', 'untrusted');--> statement-breakpoint
CREATE TABLE "artifacts" (
	"attempt" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"job_id" uuid NOT NULL,
	"name" text NOT NULL,
	"object_key" text NOT NULL UNIQUE,
	"organization_id" text NOT NULL,
	"size_bytes" bigint NOT NULL,
	CONSTRAINT "artifacts_name_key" UNIQUE("job_id","attempt","name")
);
--> statement-breakpoint
CREATE TABLE "job_attempts" (
	"attempt" integer,
	"exit_code" integer,
	"failure_reason" text,
	"finished_at" timestamp with time zone,
	"job_id" uuid,
	"log_uri" text,
	"organization_id" text NOT NULL,
	"runner_id" uuid,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "job_attempts_pkey" PRIMARY KEY("job_id","attempt"),
	CONSTRAINT "job_attempts_tenant_key" UNIQUE("organization_id","job_id","attempt")
);
--> statement-breakpoint
CREATE TABLE "job_dependencies" (
	"depends_on_job_id" uuid,
	"job_id" uuid,
	"organization_id" text NOT NULL,
	"pipeline_id" uuid NOT NULL,
	CONSTRAINT "job_dependencies_pkey" PRIMARY KEY("job_id","depends_on_job_id"),
	CONSTRAINT "job_dependencies_not_self" CHECK ("job_id" <> "depends_on_job_id")
);
--> statement-breakpoint
CREATE TABLE "jobs" (
	"attempt" integer DEFAULT 0 NOT NULL,
	"cancel_requested_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"lease_expires_at" timestamp with time zone,
	"max_attempts" integer DEFAULT 3 NOT NULL,
	"name" text NOT NULL,
	"organization_id" text NOT NULL,
	"pipeline_id" uuid NOT NULL,
	"priority" integer DEFAULT 0 NOT NULL,
	"queue_timeout_seconds" integer DEFAULT 86400 NOT NULL,
	"queued_at" timestamp with time zone,
	"required_tags" text[] DEFAULT '{}'::text[] NOT NULL,
	"runner_id" uuid,
	"spec" jsonb NOT NULL,
	"started_at" timestamp with time zone,
	"status" "job_status" DEFAULT 'PENDING'::"job_status" NOT NULL,
	"timeout_seconds" integer DEFAULT 3600 NOT NULL,
	CONSTRAINT "jobs_tenant_key" UNIQUE("organization_id","id"),
	CONSTRAINT "jobs_pipeline_key" UNIQUE("organization_id","pipeline_id","id"),
	CONSTRAINT "jobs_name_key" UNIQUE("pipeline_id","name"),
	CONSTRAINT "jobs_attempts" CHECK ("attempt" >= 0 AND "max_attempts" >= 1 AND "attempt" <= "max_attempts"),
	CONSTRAINT "jobs_running_has_lease" CHECK ("status" <> 'RUNNING' OR "lease_expires_at" IS NOT NULL)
);
--> statement-breakpoint
CREATE TABLE "organization_limits" (
	"allow_global_fleet" boolean DEFAULT false NOT NULL,
	"max_artifact_bytes" bigint DEFAULT 1073741824 NOT NULL,
	"max_concurrent_jobs" integer DEFAULT 10 NOT NULL,
	"max_job_timeout_seconds" integer DEFAULT 3600 NOT NULL,
	"max_log_bytes" bigint DEFAULT 104857600 NOT NULL,
	"organization_id" text PRIMARY KEY,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "organization_limits_positive" CHECK ("max_concurrent_jobs" >= 0 AND "max_job_timeout_seconds" > 0 AND "max_artifact_bytes" >= 0 AND "max_log_bytes" >= 0)
);
--> statement-breakpoint
CREATE TABLE "pipelines" (
	"commit_sha" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"error" text,
	"finished_at" timestamp with time zone,
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" text NOT NULL,
	"project_id" uuid NOT NULL,
	"pull_request_number" integer,
	"ref" text NOT NULL,
	"status" "pipeline_status" DEFAULT 'PENDING'::"pipeline_status" NOT NULL,
	"trigger_type" "trigger_type" NOT NULL,
	"triggered_by_user_id" text,
	"trust" "trust_level" DEFAULT 'untrusted'::"trust_level" NOT NULL,
	CONSTRAINT "pipelines_tenant_key" UNIQUE("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "projects" (
	"default_branch" text DEFAULT 'main' NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"name" text NOT NULL,
	"organization_id" text NOT NULL,
	"repo_url" text NOT NULL,
	"repository_id" bigint,
	"scm_installation_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "projects_tenant_key" UNIQUE("organization_id","id"),
	CONSTRAINT "projects_name_key" UNIQUE("organization_id","name")
);
--> statement-breakpoint
CREATE TABLE "runner_registration_tokens" (
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by_user_id" text,
	"expires_at" timestamp with time zone NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organization_id" text,
	"scope" "runner_scope" NOT NULL,
	"token_hash" text NOT NULL UNIQUE,
	"used_at" timestamp with time zone,
	CONSTRAINT "runner_registration_tokens_scope_organization" CHECK (("scope" = 'global') = ("organization_id" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "runners" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"is_one_shot" boolean DEFAULT false NOT NULL,
	"isolation_tier" "isolation_tier" NOT NULL,
	"labels" text[] DEFAULT '{}'::text[] NOT NULL,
	"last_heartbeat_at" timestamp with time zone,
	"name" text NOT NULL,
	"organization_id" text,
	"provider" "runner_provider" NOT NULL,
	"scope" "runner_scope" NOT NULL,
	"status" "runner_status" DEFAULT 'OFFLINE'::"runner_status" NOT NULL,
	"token_hash" text NOT NULL UNIQUE,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "runners_scope_organization" CHECK (("scope" = 'global') = ("organization_id" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "scm_installations" (
	"account_login" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"installation_id" bigint NOT NULL UNIQUE,
	"organization_id" text NOT NULL,
	CONSTRAINT "scm_installations_tenant_key" UNIQUE("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "secrets" (
	"auth_tag" text NOT NULL,
	"ciphertext" text NOT NULL,
	"created_by_user_id" text,
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"iv" text NOT NULL,
	"kek_version" integer NOT NULL,
	"key" text NOT NULL,
	"organization_id" text NOT NULL,
	"project_id" uuid NOT NULL,
	"wrapped_dek" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "secrets_key_key" UNIQUE("project_id","key")
);
--> statement-breakpoint
CREATE TABLE "webhook_deliveries" (
	"delivery_id" text PRIMARY KEY,
	"event" text NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "artifacts_org_created_idx" ON "artifacts" ("organization_id","created_at");--> statement-breakpoint
CREATE INDEX "job_attempts_runner_idx" ON "job_attempts" ("runner_id");--> statement-breakpoint
CREATE INDEX "job_dependencies_depends_on_idx" ON "job_dependencies" ("depends_on_job_id");--> statement-breakpoint
CREATE INDEX "jobs_claim_idx" ON "jobs" ("priority" DESC NULLS LAST,"queued_at") WHERE "status" = 'QUEUED';--> statement-breakpoint
CREATE INDEX "jobs_lease_idx" ON "jobs" ("status","lease_expires_at");--> statement-breakpoint
CREATE INDEX "jobs_org_created_idx" ON "jobs" ("organization_id","created_at");--> statement-breakpoint
CREATE INDEX "jobs_org_running_idx" ON "jobs" ("organization_id") WHERE "status" = 'RUNNING';--> statement-breakpoint
CREATE INDEX "pipelines_org_created_idx" ON "pipelines" ("organization_id","created_at");--> statement-breakpoint
CREATE INDEX "pipelines_project_created_idx" ON "pipelines" ("project_id","created_at");--> statement-breakpoint
CREATE INDEX "projects_org_created_idx" ON "projects" ("organization_id","created_at");--> statement-breakpoint
CREATE INDEX "projects_repository_idx" ON "projects" ("repository_id");--> statement-breakpoint
CREATE INDEX "runners_org_created_idx" ON "runners" ("organization_id","created_at");--> statement-breakpoint
CREATE INDEX "secrets_org_created_idx" ON "secrets" ("organization_id","created_at");--> statement-breakpoint
CREATE INDEX "webhook_deliveries_received_idx" ON "webhook_deliveries" ("received_at");--> statement-breakpoint
ALTER TABLE "artifacts" ADD CONSTRAINT "artifacts_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "artifacts" ADD CONSTRAINT "artifacts_attempt_fk" FOREIGN KEY ("organization_id","job_id","attempt") REFERENCES "job_attempts"("organization_id","job_id","attempt") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "job_attempts" ADD CONSTRAINT "job_attempts_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "job_attempts" ADD CONSTRAINT "job_attempts_runner_id_runners_id_fkey" FOREIGN KEY ("runner_id") REFERENCES "runners"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "job_attempts" ADD CONSTRAINT "job_attempts_job_fk" FOREIGN KEY ("organization_id","job_id") REFERENCES "jobs"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "job_dependencies" ADD CONSTRAINT "job_dependencies_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "job_dependencies" ADD CONSTRAINT "job_dependencies_job_fk" FOREIGN KEY ("organization_id","pipeline_id","job_id") REFERENCES "jobs"("organization_id","pipeline_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "job_dependencies" ADD CONSTRAINT "job_dependencies_depends_on_fk" FOREIGN KEY ("organization_id","pipeline_id","depends_on_job_id") REFERENCES "jobs"("organization_id","pipeline_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_runner_id_runners_id_fkey" FOREIGN KEY ("runner_id") REFERENCES "runners"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_pipeline_fk" FOREIGN KEY ("organization_id","pipeline_id") REFERENCES "pipelines"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "organization_limits" ADD CONSTRAINT "organization_limits_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "pipelines" ADD CONSTRAINT "pipelines_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "pipelines" ADD CONSTRAINT "pipelines_triggered_by_user_id_user_id_fkey" FOREIGN KEY ("triggered_by_user_id") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "pipelines" ADD CONSTRAINT "pipelines_project_fk" FOREIGN KEY ("organization_id","project_id") REFERENCES "projects"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_installation_fk" FOREIGN KEY ("organization_id","scm_installation_id") REFERENCES "scm_installations"("organization_id","id");--> statement-breakpoint
ALTER TABLE "runner_registration_tokens" ADD CONSTRAINT "runner_registration_tokens_created_by_user_id_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "runner_registration_tokens" ADD CONSTRAINT "runner_registration_tokens_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "runners" ADD CONSTRAINT "runners_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "scm_installations" ADD CONSTRAINT "scm_installations_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "secrets" ADD CONSTRAINT "secrets_created_by_user_id_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "secrets" ADD CONSTRAINT "secrets_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "secrets" ADD CONSTRAINT "secrets_project_fk" FOREIGN KEY ("organization_id","project_id") REFERENCES "projects"("organization_id","id") ON DELETE CASCADE;