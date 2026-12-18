-- ============================================================
-- 020: Personal API tokens (api_tokens)
-- ============================================================
-- Lets an automated agent call the API over plain HTTP with
--   Authorization: Bearer jt_<43 base64url chars>
-- instead of driving the web UI. Tokens are minted and revoked on
-- the dashboard (/dashboard/api-tokens, session only) and checked by
-- lib/api-auth.ts.
--
-- Only the SHA-256 hex digest of a token is stored (token_hash);
-- the plaintext is shown to the user once, at creation.
-- token_prefix keeps the first characters ("jt_" + 8) for display.
-- Revoking sets revoked_at; revoked rows are never accepted again.
--
-- Access model is the same as 017: RLS on with NO policies, no
-- grants for anon / authenticated. Only the service role (Next.js
-- API routes via supabaseAdmin) can read or write this table.
--
-- Safe to run more than once. Run in Supabase Studio → SQL Editor.
--
-- Rollback (deletes every token; agents using them get 401):
--   BEGIN;
--   DROP TABLE IF EXISTS api_tokens;
--   COMMIT;
-- ============================================================

BEGIN;

-- 1. Table ------------------------------------------------------
CREATE TABLE IF NOT EXISTS api_tokens (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name          text        NOT NULL
                            CHECK (char_length(btrim(name)) BETWEEN 1 AND 100),
  token_hash    text        NOT NULL UNIQUE
                            CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  token_prefix  text        NOT NULL
                            CHECK (char_length(token_prefix) BETWEEN 4 AND 16),
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_used_at  timestamptz,
  revoked_at    timestamptz
);

-- token_hash lookups use the UNIQUE index. Listing is per user.
CREATE INDEX IF NOT EXISTS idx_api_tokens_user_id ON api_tokens(user_id);

-- 2. Lock it down (see 017) ------------------------------------
ALTER TABLE api_tokens ENABLE ROW LEVEL SECURITY;

-- Drop any policy that may have been added by hand: deny-all only.
DO $$
DECLARE pol record;
BEGIN
  FOR pol IN
    SELECT policyname FROM pg_policies
     WHERE schemaname = 'public' AND tablename = 'api_tokens'
  LOOP
    EXECUTE format('DROP POLICY %I ON public.api_tokens', pol.policyname);
  END LOOP;
END $$;

REVOKE ALL ON api_tokens FROM PUBLIC, anon, authenticated;
GRANT  ALL ON api_tokens TO service_role;

COMMIT;

-- 3. Verify ----------------------------------------------------
-- Expected: one row, rls_enabled = true, policies = 0,
-- anon_select = false, authenticated_select = false,
-- service_role_select = true.
SELECT c.relname                                        AS table_name,
       c.relrowsecurity                                 AS rls_enabled,
       (SELECT count(*) FROM pg_policies p
         WHERE p.schemaname = 'public'
           AND p.tablename = 'api_tokens')              AS policies,
       has_table_privilege('anon',          'public.api_tokens', 'SELECT') AS anon_select,
       has_table_privilege('authenticated', 'public.api_tokens', 'SELECT') AS authenticated_select,
       has_table_privilege('service_role',  'public.api_tokens', 'SELECT') AS service_role_select
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE n.nspname = 'public' AND c.relname = 'api_tokens';
