-- This fixture runs only against the ephemeral PostgreSQL service in GitHub Actions.
-- It creates minimal source-table baselines, applies the v3 migration and exercises
-- typed payload validation, manifest creation, restore, and privilege boundaries.

\set ON_ERROR_STOP on

DO $roles$
DECLARE
  v_role text;
BEGIN
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_role) THEN
      EXECUTE format('CREATE ROLE %I NOLOGIN', v_role);
    END IF;
  END LOOP;
END;
$roles$;

CREATE SCHEMA IF NOT EXISTS private;
GRANT USAGE ON SCHEMA public, private TO service_role;

CREATE TABLE private.luna_research_monthly_price_factors_v2 (
  dataset_id uuid NOT NULL,
  symbol text NOT NULL,
  month_end date NOT NULL,
  observation_date date NOT NULL,
  available_at timestamptz,
  close numeric,
  adj_close numeric,
  mom1 numeric,
  mom3 numeric,
  mom6 numeric,
  mom12 numeric,
  high52_ratio numeric,
  vol20 numeric,
  maxdd60 numeric,
  avg_amount20 numeric,
  source text,
  feature_version text NOT NULL DEFAULT 'LUNA_MONTHLY_FACTORS_V2_20261014',
  is_pit_verified boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (dataset_id, symbol, month_end)
);

CREATE TABLE private.luna_research_factor_ranks_v2 (
  dataset_id uuid NOT NULL,
  symbol text NOT NULL,
  month_end date NOT NULL,
  observation_date date NOT NULL,
  adj_close numeric NOT NULL,
  r_mom1 numeric,
  r_mom3 numeric,
  r_mom6 numeric,
  r_mom12 numeric,
  r_high52_ratio numeric,
  r_vol20 numeric,
  r_maxdd60 numeric,
  r_avg_amount20 numeric,
  rank_version text NOT NULL DEFAULT 'LUNA_FACTOR_RANKS_V2_20261014',
  source_feature_version text NOT NULL DEFAULT 'LUNA_MONTHLY_FACTORS_V2_20261014',
  created_at timestamptz NOT NULL DEFAULT now(),
  forward_return numeric,
  PRIMARY KEY (dataset_id, symbol, month_end, rank_version)
);

CREATE OR REPLACE FUNCTION public.luna_get_monthly_factor_archive_signature_v1(
  p_dataset_id uuid,
  p_month_end date
)
RETURNS jsonb
LANGUAGE sql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'private'
AS $signature$
SELECT jsonb_build_object(
 'dataset_id',p_dataset_id,
 'month_end',p_month_end,
 'factor_row_count',(SELECT count(*)::bigint
   FROM private.luna_research_monthly_price_factors_v2
   WHERE dataset_id=p_dataset_id AND month_end=p_month_end),
 'factor_source_md5',(SELECT md5(coalesce(string_agg(to_jsonb(f)::text,E'\n' ORDER BY f.symbol),''))
   FROM private.luna_research_monthly_price_factors_v2 f
   WHERE dataset_id=p_dataset_id AND month_end=p_month_end),
 'rank_row_count',(SELECT count(*)::bigint
   FROM private.luna_research_factor_ranks_v2
   WHERE dataset_id=p_dataset_id AND month_end=p_month_end),
 'rank_source_md5',(SELECT md5(coalesce(string_agg(to_jsonb(r)::text,E'\n' ORDER BY r.symbol,r.rank_version),''))
   FROM private.luna_research_factor_ranks_v2 r
   WHERE dataset_id=p_dataset_id AND month_end=p_month_end)
);
$signature$;

\i supabase/migrations/20261209190000_luna_monthly_factor_archive_ndjson_v2.sql

DO $test$
DECLARE
  v_dataset uuid := '1af83c59-a56f-461f-b03e-f3d04e67e384';
  v_month date := date '2026-01-01';
  v_factor_page jsonb;
  v_rank_page jsonb;
  v_payload text;
  v_bad_payload text;
  v_validation jsonb;
  v_manifest jsonb;
  v_restore jsonb;
  v_rejected boolean := false;
BEGIN
  INSERT INTO private.luna_research_monthly_price_factors_v2 (
    dataset_id,symbol,month_end,observation_date,available_at,close,adj_close,
    mom1,mom3,mom6,mom12,high52_ratio,vol20,maxdd60,avg_amount20,source,
    feature_version,is_pit_verified,updated_at
  ) VALUES (
    v_dataset,'TST',v_month,date '2026-01-30','2026-01-30 10:00:00+00',
    123.456789012345678901234567890123456789,
    121.987654321098765432109876543210987654,
    0.123456789012345678901234567890123456789,
    0.223456789012345678901234567890123456789,
    0.323456789012345678901234567890123456789,
    0.423456789012345678901234567890123456789,
    0.923456789012345678901234567890123456789,
    0.023456789012345678901234567890123456789,
    -0.123456789012345678901234567890123456789,
    987654.123456789012345678901234567890123456,
    'CI_FIXTURE','LUNA_MONTHLY_FACTORS_V2_20261014',false,
    '2026-10-14 08:43:42+00'
  );

  INSERT INTO private.luna_research_factor_ranks_v2 (
    dataset_id,symbol,month_end,observation_date,adj_close,
    r_mom1,r_mom3,r_mom6,r_mom12,r_high52_ratio,r_vol20,r_maxdd60,
    r_avg_amount20,rank_version,source_feature_version,created_at,forward_return
  ) VALUES (
    v_dataset,'TST',v_month,date '2026-01-30',
    121.987654321098765432109876543210987654,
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
    '2026-10-14 09:23:36+00',
    0.0123456789012345678901234567890123456789
  );

  v_factor_page := public.luna_export_monthly_factor_archive_ndjson_page_v2(
    v_dataset,v_month,'FACTORS',NULL,NULL,500
  );
  v_rank_page := public.luna_export_monthly_factor_archive_ndjson_page_v2(
    v_dataset,v_month,'RANKS',NULL,NULL,500
  );
  IF (v_factor_page->>'row_count')::integer <> 1
     OR (v_rank_page->>'row_count')::integer <> 1 THEN
    RAISE EXCEPTION 'POSTGRES_EXPORT_ROW_COUNT_TEST_FAILED';
  END IF;

  v_payload := (v_factor_page->>'rows_ndjson') || E'\n' ||
               (v_rank_page->>'rows_ndjson');

  v_validation := private.luna_validate_monthly_factor_archive_ndjson_v2(
    v_dataset,v_month,v_payload
  );
  IF v_validation->>'status' <> 'POSTGRES_PAYLOAD_SIGNATURE_VERIFIED' THEN
    RAISE EXCEPTION 'POSTGRES_TYPED_PAYLOAD_VALIDATION_FAILED';
  END IF;

  v_manifest := public.luna_record_monthly_factor_archive_manifest_v2(
    v_dataset,v_month,
    'luna-derived-archive',
    'luna-monthly-research-factors-v3/' || v_dataset::text || '/' || v_month::text || '.ndjson.gz',
    v_payload,
    octet_length(v_payload),
    100,
    repeat('a',64),
    repeat('b',64)
  );
  IF v_manifest->>'status' <> 'VERIFIED_POSTGRES_NDJSON_V2' THEN
    RAISE EXCEPTION 'POSTGRES_MANIFEST_VERIFICATION_FAILED';
  END IF;
  IF position(
       'pg_advisory_xact_lock' IN pg_get_functiondef(
         'public.luna_record_monthly_factor_archive_manifest_v2(uuid,date,text,text,text,bigint,bigint,text,text)'::regprocedure
       )
     ) = 0 THEN
    RAISE EXCEPTION 'POSTGRES_MANIFEST_CONCURRENCY_LOCK_MISSING';
  END IF;

  -- A payload with one numeric value changed must not pass the recorded signature.
  v_bad_payload := replace(
    v_payload,
    '123.456789012345678901234567890123456789',
    '123.456789012345678901234567890123456780'
  );
  BEGIN
    PERFORM private.luna_validate_monthly_factor_archive_ndjson_v2(
      v_dataset,v_month,v_bad_payload
    );
  EXCEPTION WHEN OTHERS THEN
    v_rejected := true;
  END;
  IF NOT v_rejected THEN
    RAISE EXCEPTION 'TAMPERED_ARCHIVE_PAYLOAD_WAS_ACCEPTED';
  END IF;

  DELETE FROM private.luna_research_monthly_price_factors_v2
    WHERE dataset_id=v_dataset AND month_end=v_month;
  DELETE FROM private.luna_research_factor_ranks_v2
    WHERE dataset_id=v_dataset AND month_end=v_month;

  v_restore := public.luna_restore_monthly_factor_archive_ndjson_v2(
    v_dataset,v_month,v_payload
  );
  IF v_restore->>'status' <> 'RESTORED_AND_POSTCHECK_VERIFIED' THEN
    RAISE EXCEPTION 'POSTGRES_ATOMIC_RESTORE_FAILED';
  END IF;
  IF (SELECT count(*) FROM private.luna_research_monthly_price_factors_v2
      WHERE dataset_id=v_dataset AND month_end=v_month) <> 1
     OR (SELECT count(*) FROM private.luna_research_factor_ranks_v2
      WHERE dataset_id=v_dataset AND month_end=v_month) <> 1 THEN
    RAISE EXCEPTION 'POSTGRES_RESTORE_ROW_COUNTS_FAILED';
  END IF;

  -- An exact second restore is idempotent and must not duplicate rows.
  v_restore := public.luna_restore_monthly_factor_archive_ndjson_v2(
    v_dataset,v_month,v_payload
  );
  IF v_restore->>'status' <> 'ALREADY_RESTORED_EXACTLY' THEN
    RAISE EXCEPTION 'POSTGRES_IDEMPOTENT_RESTORE_FAILED';
  END IF;

  IF has_function_privilege(
       'anon',
       'private.luna_validate_monthly_factor_archive_ndjson_v2(uuid,date,text)'::regprocedure,
       'EXECUTE'
     )
     OR has_function_privilege(
       'authenticated',
       'private.luna_validate_monthly_factor_archive_ndjson_v2(uuid,date,text)'::regprocedure,
       'EXECUTE'
     )
     OR NOT has_function_privilege(
       'service_role',
       'private.luna_validate_monthly_factor_archive_ndjson_v2(uuid,date,text)'::regprocedure,
       'EXECUTE'
     ) THEN
    RAISE EXCEPTION 'POSTGRES_ARCHIVE_VALIDATOR_ACL_TEST_FAILED';
  END IF;
END;
$test$;

SELECT 'LUNA_ARCHIVE_V3_POSTGRES_INTEGRATION_OK' AS status;
