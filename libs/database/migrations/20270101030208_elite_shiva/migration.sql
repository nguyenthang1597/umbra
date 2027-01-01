CREATE TYPE "notification_channel_kind" AS ENUM('webhook', 'slack', 'discord');--> statement-breakpoint
CREATE TYPE "notification_delivery_status" AS ENUM('PENDING', 'DELIVERED', 'FAILED');--> statement-breakpoint
CREATE TABLE "audit_logs" (
	"action" text NOT NULL,
	"actor_user_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"ip_address" text,
	"metadata" jsonb DEFAULT '{}' NOT NULL,
	"organization_id" text NOT NULL,
	"resource_id" text,
	"resource_type" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "notification_channels" (
	"enabled" boolean DEFAULT true NOT NULL,
	"events" text[] NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"kind" "notification_channel_kind" NOT NULL,
	"name" text NOT NULL,
	"organization_id" text NOT NULL,
	"project_id" uuid,
	"secret_auth_tag" text,
	"secret_ciphertext" text,
	"secret_iv" text,
	"secret_kek_version" integer,
	"secret_wrapped_dek" text,
	"url" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "notification_deliveries" (
	"attempts" integer DEFAULT 0 NOT NULL,
	"channel_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"delivered_at" timestamp with time zone,
	"event" text NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"last_error" text,
	"last_status_code" integer,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"organization_id" text NOT NULL,
	"payload" jsonb NOT NULL,
	"pipeline_id" uuid,
	"status" "notification_delivery_status" DEFAULT 'PENDING'::"notification_delivery_status" NOT NULL
);
--> statement-breakpoint
CREATE INDEX "audit_logs_org_created_idx" ON "audit_logs" ("organization_id","created_at");--> statement-breakpoint
CREATE INDEX "audit_logs_org_action_created_idx" ON "audit_logs" ("organization_id","action","created_at");--> statement-breakpoint
CREATE INDEX "notification_channels_org_project_idx" ON "notification_channels" ("organization_id","project_id") WHERE "enabled" = true;--> statement-breakpoint
CREATE INDEX "notification_deliveries_pending_idx" ON "notification_deliveries" ("next_attempt_at") WHERE "status" = 'PENDING';--> statement-breakpoint
CREATE INDEX "notification_deliveries_channel_created_idx" ON "notification_deliveries" ("channel_id","created_at");--> statement-breakpoint
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_actor_user_id_user_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "notification_channels" ADD CONSTRAINT "notification_channels_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "notification_channels" ADD CONSTRAINT "notification_channels_project_fk" FOREIGN KEY ("organization_id","project_id") REFERENCES "projects"("organization_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "notification_deliveries" ADD CONSTRAINT "notification_deliveries_md7Eei2XqVLr_fkey" FOREIGN KEY ("channel_id") REFERENCES "notification_channels"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "notification_deliveries" ADD CONSTRAINT "notification_deliveries_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "notification_deliveries" ADD CONSTRAINT "notification_deliveries_pipeline_id_pipelines_id_fkey" FOREIGN KEY ("pipeline_id") REFERENCES "pipelines"("id") ON DELETE SET NULL;