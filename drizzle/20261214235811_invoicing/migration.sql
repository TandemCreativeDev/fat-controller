CREATE TYPE "invoice_line_split" AS ENUM('single', 'member');--> statement-breakpoint
CREATE TYPE "invoice_entry_tag_status" AS ENUM('untagged', 'tagged', 'failed');--> statement-breakpoint
CREATE TYPE "invoice_run_source" AS ENUM('scheduled', 'manual');--> statement-breakpoint
CREATE TYPE "invoice_run_status" AS ENUM('pending', 'created', 'failed', 'tagged');--> statement-breakpoint
CREATE TABLE "xero_item" (
	"item_id" uuid PRIMARY KEY,
	"code" text NOT NULL UNIQUE,
	"name" text,
	"is_sold" boolean DEFAULT false NOT NULL,
	"sales_unit_price" numeric(18,4),
	"sales_tax_type" text,
	"updated_at" timestamp with time zone,
	"raw" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "invoice_run" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"project_id" uuid NOT NULL,
	"window_from" timestamp with time zone NOT NULL,
	"window_to" timestamp with time zone NOT NULL,
	"cutoff_at" timestamp with time zone NOT NULL,
	"status" "invoice_run_status" DEFAULT 'pending'::"invoice_run_status" NOT NULL,
	"source" "invoice_run_source" NOT NULL,
	"xero_invoice_id" uuid CONSTRAINT "invoice_run_xero_invoice_id_key" UNIQUE,
	"xero_invoice_number" text,
	"total_gbp" numeric(14,2) NOT NULL,
	"solidtime_total_gbp" numeric(14,2),
	"due_date" date,
	"error" text,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "invoice_run_window_order" CHECK ("window_from" < "window_to"),
	CONSTRAINT "invoice_run_created_has_invoice" CHECK ("status" not in ('created', 'tagged') or "xero_invoice_id" is not null),
	CONSTRAINT "invoice_run_created_has_number" CHECK ("status" not in ('created', 'tagged') or "xero_invoice_number" is not null)
);
--> statement-breakpoint
CREATE TABLE "invoice_run_entry" (
	"run_id" uuid,
	"time_entry_id" uuid CONSTRAINT "invoice_run_entry_time_entry_id_key" UNIQUE,
	"duration_seconds" integer NOT NULL,
	"tag_status" "invoice_entry_tag_status" DEFAULT 'untagged'::"invoice_entry_tag_status" NOT NULL,
	"tag_error" text,
	CONSTRAINT "invoice_run_entry_pkey" PRIMARY KEY("run_id","time_entry_id"),
	CONSTRAINT "invoice_run_entry_duration_positive" CHECK ("duration_seconds" > 0)
);
--> statement-breakpoint
ALTER TABLE "project" ADD COLUMN "xero_item_code" text;--> statement-breakpoint
ALTER TABLE "project" ADD COLUMN "invoice_line_split" "invoice_line_split" DEFAULT 'single'::"invoice_line_split" NOT NULL;--> statement-breakpoint
ALTER TABLE "project" ADD COLUMN "invoice_tag_template" text DEFAULT '{number}' NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "invoice_run_xero_invoice_number_upper_key" ON "invoice_run" (upper("xero_invoice_number"));--> statement-breakpoint
CREATE INDEX "invoice_run_project_cutoff_at_idx" ON "invoice_run" ("project_id","cutoff_at");--> statement-breakpoint
ALTER TABLE "invoice_run" ADD CONSTRAINT "invoice_run_project_id_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "invoice_run" ADD CONSTRAINT "invoice_run_created_by_user_id_fkey" FOREIGN KEY ("created_by") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "invoice_run_entry" ADD CONSTRAINT "invoice_run_entry_run_id_invoice_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "invoice_run"("id") ON DELETE CASCADE;--> statement-breakpoint
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'fc_analyst') THEN GRANT SELECT ON "invoice_run", "invoice_run_entry", "xero_item" TO fc_analyst; END IF; END $$;
