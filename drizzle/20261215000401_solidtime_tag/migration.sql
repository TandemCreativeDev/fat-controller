CREATE TABLE "solidtime_tag" (
	"id" uuid PRIMARY KEY,
	"name" text NOT NULL,
	"synced_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'fc_analyst') THEN GRANT SELECT ON "solidtime_tag" TO fc_analyst; END IF; END $$;
