-- Synthetic-only fixture for the local Archive v3 Edge Function integration test.
-- Run only after monthly-factor-archive-v3.postgres.sql on an ephemeral local database.

\set ON_ERROR_STOP on

CREATE OR REPLACE FUNCTION public.luna_validate_research_scheduler_token(p_token text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'pg_catalog'
AS $function$
  SELECT p_token = 'luna-worker-e2e-ci-token';
$function$;

REVOKE ALL ON FUNCTION public.luna_validate_research_scheduler_token(text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.luna_validate_research_scheduler_token(text)
  TO service_role;

CREATE OR REPLACE FUNCTION public.luna_test_clear_monthly_factor_archive_e2e(
  p_dataset_id uuid,
  p_month_end date
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'private'
AS $function$
DECLARE
  v_factors bigint := 0;
  v_ranks bigint := 0;
BEGIN
  DELETE FROM private.luna_research_monthly_price_factors_v2
  WHERE dataset_id = p_dataset_id AND month_end = p_month_end;
  GET DIAGNOSTICS v_factors = ROW_COUNT;

  DELETE FROM private.luna_research_factor_ranks_v2
  WHERE dataset_id = p_dataset_id AND month_end = p_month_end;
  GET DIAGNOSTICS v_ranks = ROW_COUNT;

  RETURN jsonb_build_object(
    'deleted_factor_rows', v_factors,
    'deleted_rank_rows', v_ranks
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.luna_test_clear_monthly_factor_archive_e2e(uuid,date)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.luna_test_clear_monthly_factor_archive_e2e(uuid,date)
  TO service_role;

INSERT INTO private.luna_research_monthly_price_factors_v2 (
  dataset_id, symbol, month_end, observation_date, available_at,
  close, adj_close, mom1, mom3, mom6, mom12, high52_ratio,
  vol20, maxdd60, avg_amount20, source, feature_version,
  is_pit_verified, updated_at
) VALUES (
  '1af83c59-a56f-461f-b03e-f3d04e67e384',
  'E2E', date '2026-02-01', date '2026-02-27', '2026-02-27 10:00:00+00',
  234.567890123456789012345678901234567890,
  230.123456789012345678901234567890123456,
  0.134567890123456789012345678901234567890,
  0.234567890123456789012345678901234567890,
  0.334567890123456789012345678901234567890,
  0.434567890123456789012345678901234567890,
  0.934567890123456789012345678901234567890,
  0.034567890123456789012345678901234567890,
  -0.134567890123456789012345678901234567890,
  765432.123456789012345678901234567890123456,
  'LOCAL_WORKER_E2E',
  'LUNA_MONTHLY_FACTORS_V2_20261014',
  true,
  '2026-12-14 00:00:00+00'
);

INSERT INTO private.luna_research_factor_ranks_v2 (
  dataset_id, symbol, month_end, observation_date, adj_close,
  r_mom1, r_mom3, r_mom6, r_mom12, r_high52_ratio, r_vol20,
  r_maxdd60, r_avg_amount20, rank_version, source_feature_version,
  created_at, forward_return
) VALUES (
  '1af83c59-a56f-461f-b03e-f3d04e67e384',
  'E2E', date '2026-02-01', date '2026-02-27',
  230.123456789012345678901234567890123456,
  0.111111111111111111111111111111111111111,
  0.222222222222222222222222222222222222222,
  0.333333333333333333333333333333333333333,
  0.444444444444444444444444444444444444444,
  0.555555555555555555555555555555555555555,
  0.666666666666666666666666666666666666666,
  0.777777777777777777777777777777777777777,
  0.888888888888888888888888888888888888888,
  'LUNA_FACTOR_RANKS_V2_20261014',
  'LUNA_MONTHLY_FACTORS_V2_20261014',
  '2026-12-14 00:05:00+00',
  0.023456789012345678901234567890123456789
);

-- Mirror the production statement-level Storage Governor guard in local CI.
CREATE TABLE IF NOT EXISTS private.luna_storage_policy_v1 (
  policy_key text PRIMARY KEY,
  research_stop_threshold_bytes bigint NOT NULL
);

INSERT INTO private.luna_storage_policy_v1 (policy_key, research_stop_threshold_bytes)
VALUES ('active', 9223372036854775807)
ON CONFLICT (policy_key)
DO UPDATE SET research_stop_threshold_bytes = EXCLUDED.research_stop_threshold_bytes;

CREATE OR REPLACE FUNCTION private.luna_guard_research_bulk_write_v1()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'private'
AS $function$
DECLARE
  v_bytes bigint := pg_database_size(current_database());
  v_stop bigint;
BEGIN
  SELECT research_stop_threshold_bytes
  INTO v_stop
  FROM private.luna_storage_policy_v1
  WHERE policy_key = 'active';

  IF v_stop IS NULL THEN
    RAISE EXCEPTION USING errcode = 'P0001', message = 'LUNA_STORAGE_POLICY_MISSING';
  END IF;

  IF v_bytes >= v_stop THEN
    RAISE EXCEPTION USING
      errcode = 'P0001',
      message = 'LUNA_STORAGE_GOVERNOR_BLOCKED_RESEARCH_WRITE',
      detail = format(
        'table=%I.%I; current_bytes=%s; research_stop_bytes=%s',
        TG_TABLE_SCHEMA, TG_TABLE_NAME, v_bytes, v_stop
      );
  END IF;

  RETURN NULL;
END;
$function$;

DROP TRIGGER IF EXISTS luna_storage_guard_monthly_factors_v1
  ON private.luna_research_monthly_price_factors_v2;
CREATE TRIGGER luna_storage_guard_monthly_factors_v1
BEFORE INSERT OR UPDATE ON private.luna_research_monthly_price_factors_v2
FOR EACH STATEMENT EXECUTE FUNCTION private.luna_guard_research_bulk_write_v1();

DROP TRIGGER IF EXISTS luna_storage_guard_factor_ranks_v1
  ON private.luna_research_factor_ranks_v2;
CREATE TRIGGER luna_storage_guard_factor_ranks_v1
BEFORE INSERT OR UPDATE ON private.luna_research_factor_ranks_v2
FOR EACH STATEMENT EXECUTE FUNCTION private.luna_guard_research_bulk_write_v1();

CREATE OR REPLACE FUNCTION public.luna_test_set_storage_research_stop_threshold_v1(
  p_threshold_bytes bigint
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'private'
AS $function$
BEGIN
  UPDATE private.luna_storage_policy_v1
  SET research_stop_threshold_bytes = p_threshold_bytes
  WHERE policy_key = 'active';
END;
$function$;

REVOKE ALL ON FUNCTION public.luna_test_set_storage_research_stop_threshold_v1(bigint)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.luna_test_set_storage_research_stop_threshold_v1(bigint)
  TO service_role;
