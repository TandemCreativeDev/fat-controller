ALTER TYPE "invoice_run_status" ADD VALUE 'released';--> statement-breakpoint
CREATE TABLE "invoice_run_released_entry" (
	"run_id" uuid,
	"time_entry_id" uuid,
	"untag" boolean NOT NULL,
	"untag_error" text,
	"released_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "invoice_run_released_entry_pkey" PRIMARY KEY("run_id","time_entry_id")
);
--> statement-breakpoint
CREATE INDEX "invoice_run_released_entry_time_entry_id_idx" ON "invoice_run_released_entry" ("time_entry_id");--> statement-breakpoint
ALTER TABLE "invoice_run_released_entry" ADD CONSTRAINT "invoice_run_released_entry_run_id_invoice_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "invoice_run"("id") ON DELETE CASCADE;