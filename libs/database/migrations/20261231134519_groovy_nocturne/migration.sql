ALTER TABLE "pipelines" ADD COLUMN "check_run_id" bigint;--> statement-breakpoint
ALTER TABLE "pipelines" ADD COLUMN "report_after" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "pipelines" ADD COLUMN "report_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "pipelines" ADD COLUMN "reported_status" "pipeline_status";--> statement-breakpoint
ALTER TABLE "webhook_deliveries" ADD COLUMN "body_hash" text NOT NULL;--> statement-breakpoint
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_body_hash_key" UNIQUE("body_hash");--> statement-breakpoint
CREATE INDEX "pipelines_unreported_idx" ON "pipelines" ("created_at") WHERE "reported_status" IS DISTINCT FROM "status";