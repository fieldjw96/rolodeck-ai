ALTER TABLE "events" ADD COLUMN "start_time" time;--> statement-breakpoint
-- The clock time an Event's Source states it starts at, in the Event's own local time; null
-- where the Source states only a date. Luma states one for every Event it publishes, so each
-- events run re-writes this on the Events it wrote before, through `persistEvents`'s
-- `on conflict do update` — and 0009 revoked table-wide `UPDATE` from this role, saying that "a
-- column added later gets no `UPDATE` for this role until a migration grants it". Without the
-- grant below, the first re-ingest of an existing Luma Event would fail, and the whole events
-- run with it. Hand-written, like 0009, 0010 and 0011: Drizzle does not model grants. This
-- widens nothing else — `INSERT` on `events` was already table-wide, and `start_time` is
-- neither `id` nor a key. See docs/adr/0013.
--
-- No backfill: every existing row starts null, which reads as "no time stated" and shows the
-- date alone, exactly as today. The daily events run fills them on its next pass.
GRANT UPDATE ("start_time") ON "events" TO rolodeck_ingest;
