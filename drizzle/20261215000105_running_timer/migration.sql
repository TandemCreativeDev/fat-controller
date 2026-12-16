CREATE TABLE "invoice_run_deferred_entry" (
	"run_id" uuid,
	"time_entry_id" uuid,
	"user_id" uuid NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	CONSTRAINT "invoice_run_deferred_entry_pkey" PRIMARY KEY("run_id","time_entry_id")
);
--> statement-breakpoint
CREATE INDEX "invoice_run_deferred_entry_time_entry_id_idx" ON "invoice_run_deferred_entry" ("time_entry_id");--> statement-breakpoint
ALTER TABLE "invoice_run_deferred_entry" ADD CONSTRAINT "invoice_run_deferred_entry_run_id_invoice_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "invoice_run"("id") ON DELETE CASCADE;--> statement-breakpoint
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'fc_analyst') THEN GRANT SELECT ON "invoice_run_deferred_entry" TO fc_analyst; END IF; END $$;
