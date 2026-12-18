-- ============================================================
-- 017: Lock the database to the server (service role) only
-- ============================================================
-- Before this migration RLS was off on most tables, and the anon
-- key ships to the browser (NEXT_PUBLIC_SUPABASE_ANON_KEY). Anyone
-- could call the Supabase REST API with it and read or change
-- every user's applications, profiles, pipelines and so on.
--
-- Access model:
--   • All reads and writes go through Next.js API routes, which
--     check the NextAuth session and filter by user_id themselves.
--   • Those routes use supabaseAdmin (SUPABASE_SERVICE_ROLE_KEY),
--     and the service role bypasses RLS.
--   • NextAuth does not issue Supabase JWTs, so auth.uid() is
--     always NULL here: per-user policies on auth.uid() would
--     never match. Instead we enable RLS with NO policies, which
--     denies everything to the anon and authenticated roles.
--
-- Safe to run more than once. Run in Supabase Studio → SQL Editor.
-- Rollback: ALTER TABLE <t> DISABLE ROW LEVEL SECURITY; and
--           GRANT ALL ON <t> TO anon, authenticated;
-- ============================================================

BEGIN;

-- 1. Enable RLS on every app table ------------------------------
ALTER TABLE users                      ENABLE ROW LEVEL SECURITY;
ALTER TABLE companies                  ENABLE ROW LEVEL SECURITY;
ALTER TABLE jobs                       ENABLE ROW LEVEL SECURITY;
ALTER TABLE applications               ENABLE ROW LEVEL SECURITY;
ALTER TABLE activity_log               ENABLE ROW LEVEL SECURITY;
ALTER TABLE pipelines                  ENABLE ROW LEVEL SECURITY;
ALTER TABLE pipeline_stages            ENABLE ROW LEVEL SECURITY;
ALTER TABLE pipeline_substatuses       ENABLE ROW LEVEL SECURITY;
ALTER TABLE search_profiles            ENABLE ROW LEVEL SECURITY;
ALTER TABLE applications_legacy_backup ENABLE ROW LEVEL SECURITY;

-- 2. Drop any existing policies on public tables ---------------
-- A leftover permissive policy (e.g. USING (true)) would keep the
-- anon key in, so start from a clean deny-all state.
DO $$
DECLARE pol record;
BEGIN
  FOR pol IN
    SELECT schemaname, tablename, policyname
    FROM pg_policies
    WHERE schemaname = 'public'
  LOOP
    EXECUTE format('DROP POLICY %I ON %I.%I',
                   pol.policyname, pol.schemaname, pol.tablename);
  END LOOP;
END $$;

-- 3. Belt and braces: revoke table and function grants ---------
REVOKE ALL ON ALL TABLES    IN SCHEMA public FROM anon, authenticated;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM anon, authenticated;
REVOKE EXECUTE ON FUNCTION seed_default_pipeline(uuid)       FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION seed_default_search_profile(uuid) FROM PUBLIC, anon, authenticated;

-- New tables created later should not be exposed by default either.
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES    FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon, authenticated;

COMMIT;

-- 4. Verify -----------------------------------------------------
-- Every row should show rls_enabled = true and policies = 0.
SELECT c.relname AS table_name,
       c.relrowsecurity AS rls_enabled,
       (SELECT count(*) FROM pg_policies p
         WHERE p.schemaname = 'public' AND p.tablename = c.relname) AS policies
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relkind = 'r'
ORDER BY c.relname;
