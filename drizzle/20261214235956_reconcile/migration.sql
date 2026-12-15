CREATE TYPE "reconcile_decision_kind" AS ENUM('window', 'lump_sum', 'skip');--> statement-breakpoint
ALTER TYPE "invoice_run_source" ADD VALUE 'reconciled';--> statement-breakpoint
CREATE TABLE "reconcile_decision" (
	"xero_invoice_id" uuid PRIMARY KEY,
	"kind" "reconcile_decision_kind" NOT NULL,
	"window_from" date,
	"window_to" date,
	"decided_by" text,
	"decided_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "reconcile_decision_window_dates" CHECK (("kind" = 'window' and "window_from" is not null and "window_to" is not null) or ("kind" <> 'window' and "window_from" is null and "window_to" is null)),
	CONSTRAINT "reconcile_decision_window_order" CHECK ("window_from" <= "window_to")
);
--> statement-breakpoint
ALTER TABLE "xero_invoice" ADD COLUMN "sent_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "xero_invoice_line" ADD COLUMN "item_code" text;--> statement-breakpoint
ALTER TABLE "reconcile_decision" ADD CONSTRAINT "reconcile_decision_xero_invoice_id_xero_invoice_invoice_id_fkey" FOREIGN KEY ("xero_invoice_id") REFERENCES "xero_invoice"("invoice_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "reconcile_decision" ADD CONSTRAINT "reconcile_decision_decided_by_user_id_fkey" FOREIGN KEY ("decided_by") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
UPDATE "xero_invoice_line" l SET "item_code" = li->>'ItemCode' FROM "xero_invoice" i, jsonb_array_elements(i."raw"->'LineItems') li WHERE l."invoice_id" = i."invoice_id" AND l."line_item_id" = (li->>'LineItemID')::uuid AND nullif(li->>'ItemCode', '') IS NOT NULL;--> statement-breakpoint
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'fc_analyst') THEN GRANT SELECT ON "reconcile_decision" TO fc_analyst; END IF; END $$;
