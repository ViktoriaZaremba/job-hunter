-- ============================================================
-- 019: New pipeline stage "HR Communication" (between Resume and
--      HR Interview)
-- ============================================================
-- An ongoing conversation with a recruiter: the resume is not
-- clearly passed yet and no interview is scheduled (clarifying
-- questions, back-and-forth). Until now these cards sat in
-- Resume → Passed.
--
-- Stage:        HR Communication, type 'normal', right after Resume
-- Substatuses:  In Progress (0), Waiting (1), Passed (2)
--               none of them closes the process
--
-- What this does:
--   1. CREATE OR REPLACE seed_default_pipeline(uuid) so new users
--      get the new stage. Substatuses of Resume / HR / Technical /
--      Final follow 004: no "Not Started" row (null = not started).
--   2. For every pipeline that has a "Resume" stage and no
--      "HR Communication" stage: shift every stage after Resume up
--      by one, insert "HR Communication" at Resume.order_idx + 1.
--   3. Insert the three substatuses for every "HR Communication"
--      stage that does not have them yet.
--   4. Re-state the 017 REVOKE on seed_default_pipeline.
--
-- Existing applications are not touched: stage_statuses is keyed
-- by stage id and board position is computed from stage order, so
-- every card keeps its column.
--
-- Safe to run more than once (pipelines that already have the
-- stage are skipped). Pipelines without a "Resume" stage are
-- skipped. If a user signs up while this runs, just run it again.
--
-- Run in Supabase Studio → SQL Editor.
--
-- Rollback (run in one transaction; review before running):
--   BEGIN;
--   -- a) Cards whose canonical stage is HR Communication go back to
--   --    Resume / Passed; cards rejected at HR Communication become
--   --    rejected at Resume.
--   UPDATE applications a
--      SET stage_statuses = jsonb_set(a.stage_statuses, ARRAY[r.id::text],
--            CASE WHEN a.stage_statuses ->> h.id::text = 'Rejected'
--                 THEN '"Rejected"'::jsonb ELSE '"Passed"'::jsonb END),
--          current_stage_id = CASE WHEN a.current_stage_id = h.id
--                                  THEN r.id ELSE a.current_stage_id END,
--          rejected_at_stage_id = CASE WHEN a.rejected_at_stage_id = h.id
--                                      THEN r.id ELSE a.rejected_at_stage_id END
--     FROM pipeline_stages h
--     JOIN pipeline_stages r ON r.pipeline_id = h.pipeline_id AND r.name = 'Resume'
--    WHERE h.name = 'HR Communication'
--      AND (a.current_stage_id = h.id OR a.rejected_at_stage_id = h.id);
--   -- b) Drop the stage's key from every stage_statuses map
--   UPDATE applications a
--      SET stage_statuses = a.stage_statuses - h.id::text
--     FROM pipeline_stages h
--    WHERE h.name = 'HR Communication' AND a.stage_statuses ? h.id::text;
--   -- c) Remember positions, delete the stage (substatuses cascade),
--   --    then shift the later stages back down (two-phase, as below)
--   CREATE TEMP TABLE _hc ON COMMIT DROP AS
--     SELECT pipeline_id, order_idx FROM pipeline_stages
--      WHERE name = 'HR Communication';
--   DELETE FROM pipeline_stages WHERE name = 'HR Communication';
--   UPDATE pipeline_stages s SET order_idx = -s.order_idx
--     FROM _hc WHERE s.pipeline_id = _hc.pipeline_id AND s.order_idx > _hc.order_idx;
--   UPDATE pipeline_stages s SET order_idx = -s.order_idx - 1
--     FROM _hc WHERE s.pipeline_id = _hc.pipeline_id AND s.order_idx < 0;
--   -- d) Re-create seed_default_pipeline without the HR Communication
--   --    block (copy section 1 below, drop that stage, shift indexes)
--   --    and re-run the REVOKE from section 4.
--   COMMIT;
-- ============================================================

BEGIN;

-- 1. seed_default_pipeline(user_id) ----------------------------
-- Same contract as 001: returns the pipeline id, no-op if the user
-- already has a pipeline. Changes vs 001:
--   • new "HR Communication" stage after Resume (later stages +1);
--   • Resume / HR / Technical / Final get Scheduled / Sent, Waiting,
--     Passed (0..2) without "Not Started", matching what 004 did to
--     existing data. 004 never updated this function, so users who
--     signed up after 004 still got a "Not Started" row.
CREATE OR REPLACE FUNCTION seed_default_pipeline(p_user_id uuid)
RETURNS uuid
LANGUAGE plpgsql
AS $$
DECLARE
  v_pipeline_id uuid;
  v_todo_id     uuid;
  v_resume_id   uuid;
  v_hrcomm_id   uuid;
  v_hr_id       uuid;
  v_tech_id     uuid;
  v_final_id    uuid;
  v_rejected_id uuid;
  v_offer_id    uuid;
  v_default_substatuses text[] := ARRAY['Scheduled / Sent','Waiting','Passed'];
  v_hrcomm_substatuses  text[] := ARRAY['In Progress','Waiting','Passed'];
  v_name text;
  v_idx  int;
BEGIN
  -- Skip if pipeline already exists
  SELECT id INTO v_pipeline_id FROM pipelines WHERE user_id = p_user_id;
  IF v_pipeline_id IS NOT NULL THEN
    RETURN v_pipeline_id;
  END IF;

  INSERT INTO pipelines (user_id) VALUES (p_user_id)
  RETURNING id INTO v_pipeline_id;

  -- Stages (order matters)
  INSERT INTO pipeline_stages (pipeline_id, name, order_idx, type)
    VALUES (v_pipeline_id, 'To-do', 0, 'normal')
    RETURNING id INTO v_todo_id;

  INSERT INTO pipeline_stages (pipeline_id, name, order_idx, type)
    VALUES (v_pipeline_id, 'Resume', 1, 'normal')
    RETURNING id INTO v_resume_id;

  INSERT INTO pipeline_stages (pipeline_id, name, order_idx, type)
    VALUES (v_pipeline_id, 'HR Communication', 2, 'normal')
    RETURNING id INTO v_hrcomm_id;

  INSERT INTO pipeline_stages (pipeline_id, name, order_idx, type)
    VALUES (v_pipeline_id, 'HR Interview', 3, 'normal')
    RETURNING id INTO v_hr_id;

  INSERT INTO pipeline_stages (pipeline_id, name, order_idx, type)
    VALUES (v_pipeline_id, 'Technical Interview', 4, 'normal')
    RETURNING id INTO v_tech_id;

  INSERT INTO pipeline_stages (pipeline_id, name, order_idx, type)
    VALUES (v_pipeline_id, 'Final Interview', 5, 'normal')
    RETURNING id INTO v_final_id;

  INSERT INTO pipeline_stages (pipeline_id, name, order_idx, type, aggregator_of)
    VALUES (v_pipeline_id, 'Rejected', 6, 'aggregator', 'rejection')
    RETURNING id INTO v_rejected_id;

  INSERT INTO pipeline_stages (pipeline_id, name, order_idx, type)
    VALUES (v_pipeline_id, 'Offer', 7, 'normal')
    RETURNING id INTO v_offer_id;

  -- Substatuses for Resume / HR / Technical / Final
  FOREACH v_name IN ARRAY v_default_substatuses LOOP
    v_idx := array_position(v_default_substatuses, v_name) - 1;
    INSERT INTO pipeline_substatuses (stage_id, name, order_idx, closes_process)
      VALUES (v_resume_id, v_name, v_idx, false);
    INSERT INTO pipeline_substatuses (stage_id, name, order_idx, closes_process)
      VALUES (v_hr_id, v_name, v_idx, false);
    INSERT INTO pipeline_substatuses (stage_id, name, order_idx, closes_process)
      VALUES (v_tech_id, v_name, v_idx, false);
    INSERT INTO pipeline_substatuses (stage_id, name, order_idx, closes_process)
      VALUES (v_final_id, v_name, v_idx, false);
  END LOOP;

  -- Substatuses for HR Communication
  FOREACH v_name IN ARRAY v_hrcomm_substatuses LOOP
    v_idx := array_position(v_hrcomm_substatuses, v_name) - 1;
    INSERT INTO pipeline_substatuses (stage_id, name, order_idx, closes_process)
      VALUES (v_hrcomm_id, v_name, v_idx, false);
  END LOOP;

  -- Substatuses for Offer
  INSERT INTO pipeline_substatuses (stage_id, name, order_idx, closes_process) VALUES
    (v_offer_id, 'Pending',  0, false),
    (v_offer_id, 'Accepted', 1, true),
    (v_offer_id, 'Declined', 2, true);

  -- To-do has no substatuses (flat column)
  -- Rejected (aggregator) has no own substatuses

  RETURN v_pipeline_id;
END;
$$;

-- 2. Add the stage to existing pipelines -----------------------
-- UNIQUE (pipeline_id, order_idx) is checked row by row, so a plain
-- "order_idx + 1" can collide. Shift in two phases instead: first
-- to negative values (order_idx is never negative), then back up.
DO $$
DECLARE
  r          record;
  v_stage_id uuid;
BEGIN
  FOR r IN
    SELECT DISTINCT ON (s.pipeline_id) s.pipeline_id, s.order_idx AS resume_idx
      FROM pipeline_stages s
     WHERE s.name = 'Resume'
       AND NOT EXISTS (
             SELECT 1 FROM pipeline_stages h
              WHERE h.pipeline_id = s.pipeline_id
                AND h.name = 'HR Communication')
     ORDER BY s.pipeline_id, s.order_idx
  LOOP
    -- x → -(x + 1) for every stage after Resume ...
    UPDATE pipeline_stages
       SET order_idx = -(order_idx + 1)
     WHERE pipeline_id = r.pipeline_id
       AND order_idx > r.resume_idx;

    -- ... then -(x + 1) → x + 1
    UPDATE pipeline_stages
       SET order_idx = -order_idx
     WHERE pipeline_id = r.pipeline_id
       AND order_idx < 0;

    INSERT INTO pipeline_stages (pipeline_id, name, order_idx, type)
      VALUES (r.pipeline_id, 'HR Communication', r.resume_idx + 1, 'normal')
      RETURNING id INTO v_stage_id;

    RAISE NOTICE 'pipeline %: HR Communication inserted at order_idx %',
      r.pipeline_id, r.resume_idx + 1;
  END LOOP;
END $$;

-- 3. Substatuses for every HR Communication stage --------------
INSERT INTO pipeline_substatuses (stage_id, name, order_idx, closes_process)
SELECT h.id, v.name, v.order_idx, false
  FROM pipeline_stages h
 CROSS JOIN (VALUES ('In Progress', 0), ('Waiting', 1), ('Passed', 2))
         AS v(name, order_idx)
 WHERE h.name = 'HR Communication'
   AND NOT EXISTS (
         SELECT 1 FROM pipeline_substatuses ss
          WHERE ss.stage_id = h.id
            AND (ss.name = v.name OR ss.order_idx = v.order_idx));

-- 4. Keep the function server-only (see 017) -------------------
-- CREATE OR REPLACE keeps existing grants; re-stated to be safe.
REVOKE EXECUTE ON FUNCTION seed_default_pipeline(uuid) FROM PUBLIC, anon, authenticated;

COMMIT;

-- 5. Verify ----------------------------------------------------
-- One row per pipeline. Expected: stages_in_order shows
-- "... Resume → HR Communication → HR Interview ...",
-- hr_comm_substatuses = 'In Progress, Waiting, Passed',
-- order_ok = true (order_idx is 0..n-1 with no gaps).
-- Pipelines without a Resume stage show has_resume = false and
-- are left as they were.
SELECT p.id    AS pipeline_id,
       u.email AS user_email,
       bool_or(s.name = 'Resume') AS has_resume,
       string_agg(s.name, ' → ' ORDER BY s.order_idx) AS stages_in_order,
       (SELECT string_agg(ss.name, ', ' ORDER BY ss.order_idx)
          FROM pipeline_stages h
          JOIN pipeline_substatuses ss ON ss.stage_id = h.id
         WHERE h.pipeline_id = p.id AND h.name = 'HR Communication')
         AS hr_comm_substatuses,
       (min(s.order_idx) = 0 AND max(s.order_idx) = count(*) - 1) AS order_ok
  FROM pipelines p
  JOIN users u ON u.id = p.user_id
  LEFT JOIN pipeline_stages s ON s.pipeline_id = p.id
 GROUP BY p.id, u.email
 ORDER BY u.email;
