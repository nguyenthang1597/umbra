CREATE TABLE "workspace_caches" (
	"cache_key" text NOT NULL,
	"committed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"last_accessed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"object_key" text NOT NULL UNIQUE,
	"organization_id" text NOT NULL,
	"project_id" uuid NOT NULL,
	"scope" text NOT NULL,
	"size_bytes" bigint NOT NULL,
	CONSTRAINT "workspace_caches_scope_key" UNIQUE("project_id","scope","cache_key"),
	CONSTRAINT "workspace_caches_size_positive" CHECK ("size_bytes" >= 0)
);
--> statement-breakpoint
CREATE INDEX "workspace_caches_lookup_idx" ON "workspace_caches" ("organization_id","project_id","scope","cache_key");--> statement-breakpoint
CREATE INDEX "workspace_caches_last_accessed_idx" ON "workspace_caches" ("last_accessed_at");--> statement-breakpoint
ALTER TABLE "workspace_caches" ADD CONSTRAINT "workspace_caches_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "workspace_caches" ADD CONSTRAINT "workspace_caches_project_fk" FOREIGN KEY ("organization_id","project_id") REFERENCES "projects"("organization_id","id") ON DELETE CASCADE;