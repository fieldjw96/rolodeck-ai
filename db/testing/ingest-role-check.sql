-- Whether `rolodeck_ingest` is any broader than the migrations make it. See docs/adr/0013.
--
-- Run by `db/ingest-role.test.ts` against a freshly migrated scratch Postgres, and nowhere else:
-- no migration runs it, and nothing runs it against the real project. So a migration that widens
-- the role fails CI, and a grant made by hand in the Supabase SQL editor is caught by nothing.
--
-- It looks at every schema that is not Postgres's own, not only the ones the app uses today: a
-- grant in a schema nobody thought to list is exactly the one nobody would notice. The
-- `has_*_privilege` functions count grants made to PUBLIC and inherited through membership, so it
-- also catches a right the role holds that nothing granted it by name.
DO $$
DECLARE
  ingest_role oid := (SELECT oid FROM pg_roles WHERE rolname = 'rolodeck_ingest');
  broader text;
BEGIN
  IF ingest_role IS NULL THEN
    RAISE EXCEPTION 'rolodeck_ingest may not be missing: no migration created it';
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_roles
    WHERE oid = ingest_role
      AND (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION 'rolodeck_ingest may not be a superuser, create roles or databases, replicate, or bypass RLS';
  END IF;

  -- A member inherits, or can SET ROLE into, whatever the role it belongs to may do.
  IF EXISTS (SELECT 1 FROM pg_auth_members WHERE member = ingest_role) THEN
    RAISE EXCEPTION 'rolodeck_ingest may not be a member of any other role';
  END IF;

  -- `pg_catalog`, `pg_toast` and the temporary schemas all begin `pg_`.
  SELECT string_agg(quote_ident(n.nspname), ', ' ORDER BY n.nspname)
  INTO broader
  FROM pg_namespace n
  WHERE n.nspname <> 'information_schema'
    AND n.nspname NOT LIKE 'pg\_%'
    AND (
      has_schema_privilege(ingest_role, n.oid, 'CREATE')
      OR (n.nspname <> 'public' AND has_schema_privilege(ingest_role, n.oid, 'USAGE'))
    );

  IF broader IS NOT NULL THEN
    RAISE EXCEPTION 'rolodeck_ingest may create in no schema and use only public, but holds more on %', broader;
  END IF;

  SELECT string_agg(format('%I.%I', n.nspname, c.relname), ', ' ORDER BY n.nspname, c.relname)
  INTO broader
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f')
    AND n.nspname <> 'information_schema'
    AND n.nspname NOT LIKE 'pg\_%'
    AND NOT (n.nspname = 'public' AND c.relname IN ('profiles', 'news_items', 'news_articles', 'news_profile_coverage', 'news_profile_site_recovery', 'events', 'event_attendances', 'job_boards', 'job_postings', 'companies'))
    AND (
      has_table_privilege(ingest_role, c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
      OR has_any_column_privilege(ingest_role, c.oid, 'SELECT, INSERT, UPDATE, REFERENCES')
    );

  IF broader IS NOT NULL THEN
    RAISE EXCEPTION 'rolodeck_ingest may hold no privilege beyond its ten tables, but can reach %', broader;
  END IF;

  -- None of its nine tables takes its key from a sequence, so it needs none at all. The `case`
  -- because Postgres may evaluate the conditions in any order, and `has_sequence_privilege`
  -- raises on a relation that is not a sequence rather than returning false.
  SELECT string_agg(format('%I.%I', n.nspname, c.relname), ', ' ORDER BY n.nspname, c.relname)
  INTO broader
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE c.relkind = 'S'
    AND n.nspname <> 'information_schema'
    AND n.nspname NOT LIKE 'pg\_%'
    AND CASE WHEN c.relkind = 'S' THEN has_sequence_privilege(ingest_role, c.oid, 'USAGE, SELECT, UPDATE') END;

  IF broader IS NOT NULL THEN
    RAISE EXCEPTION 'rolodeck_ingest may hold no privilege on a sequence, but can reach %', broader;
  END IF;

  -- TRUNCATE is checked on its own tables too: unlike DELETE, it does not consult RLS at all.
  SELECT string_agg(c.relname, ', ' ORDER BY c.relname)
  INTO broader
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relname IN ('profiles', 'news_items', 'news_articles', 'news_profile_coverage', 'news_profile_site_recovery', 'events', 'event_attendances', 'job_boards', 'job_postings', 'companies')
    AND (
      has_table_privilege(ingest_role, c.oid, 'TRUNCATE, REFERENCES, TRIGGER')
      OR (c.relname <> 'event_attendances' AND has_table_privilege(ingest_role, c.oid, 'DELETE'))
    );

  IF broader IS NOT NULL THEN
    RAISE EXCEPTION 'rolodeck_ingest may only select, insert and update (and delete Attendance), but holds more on %', broader;
  END IF;

  -- Its RLS policies are `with check (true)`, so the column grant is all that stops an update
  -- rewriting a row's identity. `owner_id` was the other column named here until docs/adr/0019
  -- took it off all four tables; what remains to protect is the primary key, and on
  -- `news_articles` the `url` that is really the key (docs/adr/0022), beside the
  -- `searched_for_profile_id` that says which Company Profile's search first stored the row and
  -- is written once (docs/adr/0024). `news_items.profile_id` is deliberately not here: ingest
  -- may correct which company an article was attributed to. Neither is `job_postings.profile_id`,
  -- for the same reason — a board read under the wrong Sibling takes its postings with it when it
  -- moves — while `job_boards.profile_id` is that table's whole key and so is named below. See
  -- docs/adr/0029.
  SELECT string_agg(format('%I.%I', c.relname, a.attname), ', ' ORDER BY c.relname, a.attname)
  INTO broader
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_attribute a ON a.attrelid = c.oid AND NOT a.attisdropped
  WHERE n.nspname = 'public'
    AND c.relname IN ('profiles', 'news_items', 'news_articles', 'news_profile_coverage', 'news_profile_site_recovery', 'events', 'event_attendances', 'job_boards', 'job_postings', 'companies')
    AND (
      a.attname IN ('id', 'owner_id')
      OR (c.relname = 'news_articles' AND a.attname IN ('url', 'searched_for_profile_id'))
      OR (c.relname = 'news_profile_coverage' AND a.attname IN ('profile_id', 'covered_at'))
      OR (c.relname = 'news_profile_site_recovery' AND a.attname IN ('profile_id', 'recovered_at'))
      OR (c.relname = 'job_boards' AND a.attname = 'profile_id')
      OR (c.relname = 'job_postings' AND a.attname IN ('provider', 'external_id', 'first_seen_at'))
    )
    AND has_column_privilege(ingest_role, c.oid, a.attnum, 'UPDATE');

  IF broader IS NOT NULL THEN
    RAISE EXCEPTION 'rolodeck_ingest may not update a row''s id, but can update %', broader;
  END IF;

  -- The column grants `0023_archive_companies` makes, asserted positively rather than only as
  -- an absence: ingest archives a company whose own Source now states it has exited, and these
  -- two columns are the whole of how (docs/adr/0031). A revoke that took them away would
  -- otherwise leave every such run failing with this file still green.
  IF NOT has_column_privilege(ingest_role, 'public.profiles'::regclass, 'archived_at', 'UPDATE')
    OR NOT has_column_privilege(ingest_role, 'public.profiles'::regclass, 'archived_reason', 'UPDATE') THEN
    RAISE EXCEPTION 'rolodeck_ingest must be able to update profiles.archived_at and profiles.archived_reason, or no company a Source states has exited is ever archived';
  END IF;

  -- And the right archiving exists in order not to need. Covered by the table-wide check above
  -- too, which names every table at once; said again here, about `profiles` alone, because this
  -- is the one an ADR could be read as having widened: docs/adr/0031 grants two columns of it
  -- and no DELETE, and the hard delete is a later Ticket with its own ADR.
  IF has_table_privilege(ingest_role, 'public.profiles'::regclass, 'DELETE, TRUNCATE') THEN
    RAISE EXCEPTION 'rolodeck_ingest may archive a Company Profile and may not delete one, but holds DELETE or TRUNCATE on public.profiles';
  END IF;

  -- `companies` is narrower than the nine tables above: select and insert, and no UPDATE on any
  -- column of it. A Company holds nothing but its own id, so there is nothing to correct, and a
  -- group whose membership changes gets a different `company_id` written onto its Company
  -- Profiles instead. See docs/adr/0028.
  IF has_any_column_privilege(ingest_role, 'public.companies'::regclass, 'UPDATE, REFERENCES') THEN
    RAISE EXCEPTION 'rolodeck_ingest may only select and insert a Company, but can update public.companies';
  END IF;

  -- Postgres makes every new function executable by PUBLIC, so this counts all of those. A
  -- SECURITY DEFINER function runs with its owner's rights, whoever calls it; any other runs with
  -- the caller's own, so it matters only where the role can reach it, which is a schema it may use.
  SELECT string_agg(p.oid::regprocedure::text, ', ' ORDER BY p.oid::regprocedure::text)
  INTO broader
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname <> 'information_schema'
    AND n.nspname NOT LIKE 'pg\_%'
    AND has_function_privilege(ingest_role, p.oid, 'EXECUTE')
    AND (p.prosecdef OR has_schema_privilege(ingest_role, n.oid, 'USAGE'));

  IF broader IS NOT NULL THEN
    RAISE EXCEPTION 'rolodeck_ingest may execute nothing at all, but can execute %', broader;
  END IF;
END
$$;
