ALTER TABLE "profiles" ADD COLUMN "founders_unanswered_runs" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
-- How many consecutive team-page runs read this company's site and got no answer from the
-- model at all. The ingest role writes it every run that touches a candidate, so it needs
-- `UPDATE` the same way `founders_sought_at` does (migration 0011). Hand-written, like 0009,
-- 0010 and 0011: Drizzle does not model grants. See docs/adr/0016 and Ticket #493.
--
-- No backfill: every existing row starts at 0, which is true for a column that did not exist
-- to count against before now.
GRANT UPDATE ("founders_unanswered_runs") ON "profiles" TO rolodeck_ingest;