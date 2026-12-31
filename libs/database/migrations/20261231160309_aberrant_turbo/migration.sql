ALTER TABLE "scm_installations" DROP CONSTRAINT "scm_installations_installation_id_key";--> statement-breakpoint
ALTER TABLE "scm_installations" ADD CONSTRAINT "scm_installations_org_installation_key" UNIQUE("organization_id","installation_id");--> statement-breakpoint
CREATE INDEX "scm_installations_installation_idx" ON "scm_installations" ("installation_id");