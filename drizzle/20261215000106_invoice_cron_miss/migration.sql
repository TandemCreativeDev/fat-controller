CREATE TYPE "invoice_cron_miss_outcome" AS ENUM('skipped', 'failed');--> statement-breakpoint
CREATE TABLE "invoice_cron_miss" (
	"project_id" uuid,
	"invoice_date" date,
	"outcome" "invoice_cron_miss_outcome" NOT NULL,
	"reason" text NOT NULL,
	"attempted_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "invoice_cron_miss_pkey" PRIMARY KEY("project_id","invoice_date")
);
--> statement-breakpoint
ALTER TABLE "invoice_cron_miss" ADD CONSTRAINT "invoice_cron_miss_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE CASCADE;--> statement-breakpoint
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'fc_analyst') THEN GRANT SELECT ON "invoice_cron_miss" TO fc_analyst; END IF; END $$;
