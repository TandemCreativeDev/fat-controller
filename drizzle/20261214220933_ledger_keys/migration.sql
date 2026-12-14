ALTER TABLE "invoice_run" DROP CONSTRAINT "invoice_run_xero_invoice_number_key";--> statement-breakpoint
ALTER TABLE "invoice_run_released_entry" ADD COLUMN "released_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "invoice_run" ADD CONSTRAINT "invoice_run_xero_invoice_id_key" UNIQUE("xero_invoice_id");--> statement-breakpoint
CREATE UNIQUE INDEX "invoice_run_xero_invoice_number_upper_key" ON "invoice_run" (upper("xero_invoice_number"));--> statement-breakpoint
CREATE INDEX "invoice_run_project_cutoff_at_idx" ON "invoice_run" ("project_id","cutoff_at");--> statement-breakpoint
CREATE INDEX "invoice_run_deferred_entry_time_entry_id_idx" ON "invoice_run_deferred_entry" ("time_entry_id");--> statement-breakpoint
CREATE INDEX "invoice_run_released_entry_time_entry_id_idx" ON "invoice_run_released_entry" ("time_entry_id");--> statement-breakpoint
ALTER TABLE "invoice_run" ADD CONSTRAINT "invoice_run_created_has_number" CHECK ("status" not in ('created', 'tagged') or "xero_invoice_number" is not null);