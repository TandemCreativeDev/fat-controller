ALTER TABLE "invoice_run" ADD COLUMN "tag_name" text;--> statement-breakpoint
ALTER TABLE "invoice_run" ADD COLUMN "tag_id" text;--> statement-breakpoint
ALTER TABLE "invoice_run" ADD CONSTRAINT "invoice_run_tag_pair" CHECK (("tag_name" is null) = ("tag_id" is null));