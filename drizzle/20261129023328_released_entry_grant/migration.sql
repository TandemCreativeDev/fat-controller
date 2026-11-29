DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'fc_analyst') THEN GRANT SELECT ON "invoice_run_released_entry" TO fc_analyst; END IF; END $$;
