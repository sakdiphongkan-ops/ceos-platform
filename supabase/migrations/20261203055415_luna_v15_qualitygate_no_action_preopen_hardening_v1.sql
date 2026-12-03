-- Resolve the two remaining review findings in the authoritative v1.5 observer:
-- (1) demote an existing BUY/SELL decision to NO_ACTION when a late/recomputed bar
--     no longer qualifies, rather than leaving a stale candidate row behind;
-- (2) skip the full first 15-minute interval after each SET session open, not only
--     the exact 10:00 / 14:30 minute.
--
-- This migration changes derived OBSERVE decisions only. It creates no orders/fills
-- and leaves all paper/portfolio/ledger tables and live-execution controls untouched.

DO $migration$
DECLARE
  v_def text;
  v_old text;
  v_new text;
BEGIN
  v_def := pg_get_functiondef(
    'public.luna_materialize_15m_qualitygate_v1(uuid,timestamp with time zone)'::regprocedure
  );

  IF position('stale_decisions AS' in v_def) = 0 THEN
    v_old := E'  )\n  insert into public.luna_shadow_15m_decisions(';
    v_new := E'  ), stale_decisions AS (\n'
      || E'    UPDATE public.luna_shadow_15m_decisions d\n'
      || E'    SET close = p.close,\n'
      || E'        ema5 = p.ema5,\n'
      || E'        ema8 = p.ema8,\n'
      || E'        ema20 = p.ema20,\n'
      || E'        ema50 = p.ema50,\n'
      || E'        momentum_1 = p.momentum_1,\n'
      || E'        momentum_4 = p.momentum_4,\n'
      || E'        momentum_16 = p.momentum_16,\n'
      || E'        atr14_pct = p.atr14_pct,\n'
      || E'        quality_score = p.quality_score,\n'
      || E'        bar_count = p.bar_count,\n'
      || E'        candidate_action = ''NO_ACTION'',\n'
      || E'        verified_book = p.verified_book,\n'
      || E'        feed_verified = v_feed_verified,\n'
      || E'        execution_blocked = NOT (p.verified_book AND v_feed_verified),\n'
      || E'        reason = ''QUALITY_GATE_RECOMPUTED_NO_ACTION'',\n'
      || E'        formula_revision = ''QUALITYGATE_15M_V1'',\n'
      || E'        created_at = now()\n'
      || E'    FROM prepared p\n'
      || E'    WHERE d.session_id = p_session_id\n'
      || E'      AND d.strategy_version = v_strategy\n'
      || E'      AND d.bar_end = p_bar_end\n'
      || E'      AND d.symbol = p.symbol\n'
      || E'      AND p.candidate_action = ''NO_ACTION''\n'
      || E'      AND d.candidate_action <> ''NO_ACTION''\n'
      || E'    RETURNING d.symbol\n'
      || E'  )\n'
      || E'  insert into public.luna_shadow_15m_decisions(';

    IF position(v_old in v_def) = 0 THEN
      RAISE EXCEPTION 'LUNA_V15_QUALITYGATE_PREPARED_ANCHOR_NOT_FOUND';
    END IF;
    v_def := replace(v_def, v_old, v_new);

    v_old := E'  from prepared p\n  where p.candidate_action <> ''NO_ACTION''';
    v_new := E'  from prepared p\n'
      || E'  cross join (select count(*) from stale_decisions) stale_sync\n'
      || E'  where p.candidate_action <> ''NO_ACTION''';

    IF position(v_old in v_def) = 0 THEN
      RAISE EXCEPTION 'LUNA_V15_QUALITYGATE_INSERT_ANCHOR_NOT_FOUND';
    END IF;
    v_def := replace(v_def, v_old, v_new);
    EXECUTE v_def;
  END IF;

  v_def := pg_get_functiondef('public.luna_run_15m_shadow_scheduler()'::regprocedure);
  IF position('v_hm < 615' in v_def) = 0 THEN
    v_old := 'if v_hm in (600,870) then';
    v_new := 'if (v_hm >= 600 and v_hm < 615) or (v_hm >= 870 and v_hm < 885) then';
    IF position(v_old in v_def) = 0 THEN
      RAISE EXCEPTION 'LUNA_V15_SCHEDULER_PREOPEN_ANCHOR_NOT_FOUND';
    END IF;
    v_def := replace(v_def, v_old, v_new);
    v_old := 'case when v_hm=600 then ''10:15'' else ''14:45'' end';
    v_new := 'case when v_hm < 615 then ''10:15'' else ''14:45'' end';
    IF position(v_old in v_def) = 0 THEN
      RAISE EXCEPTION 'LUNA_V15_SCHEDULER_NEXT_BAR_ANCHOR_NOT_FOUND';
    END IF;
    v_def := replace(v_def, v_old, v_new);
    EXECUTE v_def;
  END IF;
END;
$migration$;

-- Retain server-only execution for all v1.5 materialization entrypoints.
REVOKE ALL ON FUNCTION public.luna_materialize_15m_qualitygate_v1(uuid,timestamp with time zone)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.luna_materialize_15m_qualitygate_v1(uuid,timestamp with time zone)
  TO service_role;

REVOKE ALL ON FUNCTION public.luna_run_15m_shadow_scheduler()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.luna_run_15m_shadow_scheduler()
  TO service_role;

REVOKE ALL ON FUNCTION public.luna_run_15m_shadow_cycle_v2(uuid,date)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.luna_run_15m_shadow_cycle_v2(uuid,date)
  TO service_role;

COMMENT ON FUNCTION public.luna_materialize_15m_qualitygate_v1(uuid,timestamp with time zone) IS
  'Authoritative v1.5 OBSERVE-only quality gate. Existing decisions are demoted to NO_ACTION when recomputation no longer qualifies; never creates orders or fills.';
