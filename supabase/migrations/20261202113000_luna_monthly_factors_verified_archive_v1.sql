-- Reversible cold archive for non-PIT-verified monthly research factor/rank panels.
-- Keep June 2026 onwards online. Archive only month_end < 2026-06-01.
-- Raw daily research prices and core trading/paper records are never touched.

CREATE TABLE IF NOT EXISTS private.luna_monthly_factor_archive_manifest_v1 (
  dataset_id uuid NOT NULL,
  month_end date NOT NULL,
  bucket_id text NOT NULL,
  object_path text NOT NULL UNIQUE,
  factor_row_count bigint NOT NULL CHECK (factor_row_count >= 0),
  rank_row_count bigint NOT NULL CHECK (rank_row_count >= 0),
  raw_bytes bigint NOT NULL CHECK (raw_bytes >= 0),
  compressed_bytes bigint NOT NULL CHECK (compressed_bytes >= 0),
  factor_source_md5 text NOT NULL CHECK (factor_source_md5 ~ '^[0-9a-f]{32}$'),
  rank_source_md5 text NOT NULL CHECK (rank_source_md5 ~ '^[0-9a-f]{32}$'),
  raw_sha256 text NOT NULL CHECK (raw_sha256 ~ '^[0-9a-f]{64}$'),
  compressed_sha256 text NOT NULL CHECK (compressed_sha256 ~ '^[0-9a-f]{64}$'),
  status text NOT NULL CHECK (status IN ('VERIFIED','RESTORED')),
  verified_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(dataset_id,month_end)
);
REVOKE ALL ON TABLE private.luna_monthly_factor_archive_manifest_v1 FROM PUBLIC,anon,authenticated;

CREATE OR REPLACE FUNCTION public.luna_get_monthly_factor_archive_signature_v1(
  p_dataset_id uuid,p_month_end date
)
RETURNS jsonb
LANGUAGE sql
SECURITY DEFINER
SET search_path TO 'pg_catalog','private'
AS $function$
SELECT jsonb_build_object(
 'dataset_id',p_dataset_id,
 'month_end',p_month_end,
 'factor_row_count',(SELECT count(*)::bigint FROM private.luna_research_monthly_price_factors_v2
   WHERE dataset_id=p_dataset_id AND month_end=p_month_end),
 'factor_source_md5',(SELECT md5(coalesce(string_agg(to_jsonb(f)::text,E'\n' ORDER BY f.symbol),'')) 
   FROM private.luna_research_monthly_price_factors_v2 f
   WHERE dataset_id=p_dataset_id AND month_end=p_month_end),
 'rank_row_count',(SELECT count(*)::bigint FROM private.luna_research_factor_ranks_v2
   WHERE dataset_id=p_dataset_id AND month_end=p_month_end),
 'rank_source_md5',(SELECT md5(coalesce(string_agg(to_jsonb(r)::text,E'\n' ORDER BY r.symbol,r.rank_version),'')) 
   FROM private.luna_research_factor_ranks_v2 r
   WHERE dataset_id=p_dataset_id AND month_end=p_month_end)
);
$function$;

CREATE OR REPLACE FUNCTION public.luna_list_monthly_factor_archive_months_v1(
  p_dataset_id uuid DEFAULT '1af83c59-a56f-461f-b03e-f3d04e67e384',
  p_before date DEFAULT '2026-06-01'
)
RETURNS jsonb
LANGUAGE sql
SECURITY DEFINER
SET search_path TO 'pg_catalog','private'
AS $function$
SELECT coalesce(jsonb_agg(x ORDER BY x.month_end),'[]'::jsonb)
FROM (
 SELECT m.month_end,
  (SELECT count(*)::bigint FROM private.luna_research_monthly_price_factors_v2 f WHERE f.dataset_id=p_dataset_id AND f.month_end=m.month_end) factor_rows,
  (SELECT count(*)::bigint FROM private.luna_research_factor_ranks_v2 r WHERE r.dataset_id=p_dataset_id AND r.month_end=m.month_end) rank_rows
 FROM (
   SELECT month_end FROM private.luna_research_monthly_price_factors_v2 WHERE dataset_id=p_dataset_id AND month_end<p_before
   UNION
   SELECT month_end FROM private.luna_research_factor_ranks_v2 WHERE dataset_id=p_dataset_id AND month_end<p_before
 ) m
) x;
$function$;

CREATE OR REPLACE FUNCTION public.luna_export_monthly_factor_archive_page_v1(
  p_dataset_id uuid,p_month_end date,p_table_kind text,
  p_after_symbol text DEFAULT NULL,p_after_rank_version text DEFAULT NULL,p_limit integer DEFAULT 1000
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog','private','pg_temp'
AS $function$
DECLARE
 v_limit integer:=greatest(1,least(coalesce(p_limit,1000),1000));
 v_rows jsonb;
 v_count integer;
 v_next_symbol text;
 v_next_version text;
BEGIN
 IF p_table_kind NOT IN ('FACTORS','RANKS') THEN RAISE EXCEPTION 'TABLE_KIND_MUST_BE_FACTORS_OR_RANKS'; END IF;
 IF p_dataset_id IS NULL OR p_month_end IS NULL THEN RAISE EXCEPTION 'DATASET_AND_MONTH_REQUIRED'; END IF;

 IF p_table_kind='FACTORS' THEN
  WITH page AS MATERIALIZED (
   SELECT * FROM private.luna_research_monthly_price_factors_v2
   WHERE dataset_id=p_dataset_id AND month_end=p_month_end
     AND (p_after_symbol IS NULL OR symbol>p_after_symbol)
   ORDER BY symbol LIMIT v_limit
  )
  SELECT coalesce(jsonb_agg(to_jsonb(page) ORDER BY symbol),'[]'::jsonb),count(*),
         (array_agg(symbol ORDER BY symbol DESC))[1],NULL
  INTO v_rows,v_count,v_next_symbol,v_next_version
  FROM page;
 ELSE
  WITH page AS MATERIALIZED (
   SELECT * FROM private.luna_research_factor_ranks_v2
   WHERE dataset_id=p_dataset_id AND month_end=p_month_end
     AND (p_after_symbol IS NULL OR (symbol,rank_version)>(p_after_symbol,coalesce(p_after_rank_version,'')))
   ORDER BY symbol,rank_version LIMIT v_limit
  )
  SELECT coalesce(jsonb_agg(to_jsonb(page) ORDER BY symbol,rank_version),'[]'::jsonb),count(*),
         (array_agg(symbol ORDER BY symbol DESC,rank_version DESC))[1],
         (array_agg(rank_version ORDER BY symbol DESC,rank_version DESC))[1]
  INTO v_rows,v_count,v_next_symbol,v_next_version
  FROM page;
 END IF;

 RETURN jsonb_build_object('rows',v_rows,'row_count',v_count,
   'next_symbol',v_next_symbol,'next_rank_version',v_next_version,'done',v_count<v_limit);
END;
$function$;

CREATE OR REPLACE FUNCTION public.luna_record_monthly_factor_archive_manifest_v1(
 p_dataset_id uuid,p_month_end date,p_bucket_id text,p_object_path text,
 p_factor_row_count bigint,p_rank_row_count bigint,p_raw_bytes bigint,p_compressed_bytes bigint,
 p_factor_source_md5 text,p_rank_source_md5 text,p_raw_sha256 text,p_compressed_sha256 text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog','private'
AS $function$
DECLARE v_sig jsonb; v_existing private.luna_monthly_factor_archive_manifest_v1%ROWTYPE;
BEGIN
 IF p_month_end>=date '2026-06-01' THEN RAISE EXCEPTION 'MONTH_WITHIN_ONLINE_RETENTION_WINDOW'; END IF;
 IF p_dataset_id IS NULL OR p_bucket_id IS NULL OR p_object_path IS NULL THEN RAISE EXCEPTION 'ARCHIVE_REQUIRED_FIELDS_MISSING'; END IF;
 IF p_factor_row_count<0 OR p_rank_row_count<0 OR p_raw_bytes<0 OR p_compressed_bytes<0
  OR p_factor_source_md5 !~ '^[0-9a-f]{32}$' OR p_rank_source_md5 !~ '^[0-9a-f]{32}$'
  OR p_raw_sha256 !~ '^[0-9a-f]{64}$' OR p_compressed_sha256 !~ '^[0-9a-f]{64}$'
 THEN RAISE EXCEPTION 'ARCHIVE_MANIFEST_INVALID_METRICS'; END IF;

 v_sig:=public.luna_get_monthly_factor_archive_signature_v1(p_dataset_id,p_month_end);
 IF (v_sig->>'factor_row_count')::bigint<>p_factor_row_count
  OR (v_sig->>'rank_row_count')::bigint<>p_rank_row_count
  OR v_sig->>'factor_source_md5'<>p_factor_source_md5
  OR v_sig->>'rank_source_md5'<>p_rank_source_md5
 THEN RAISE EXCEPTION 'MONTHLY_FACTOR_SOURCE_SIGNATURE_MISMATCH'; END IF;

 SELECT * INTO v_existing FROM private.luna_monthly_factor_archive_manifest_v1
 WHERE dataset_id=p_dataset_id AND month_end=p_month_end;
 IF FOUND AND (
  v_existing.factor_row_count<>p_factor_row_count OR v_existing.rank_row_count<>p_rank_row_count
  OR v_existing.factor_source_md5<>p_factor_source_md5 OR v_existing.rank_source_md5<>p_rank_source_md5
  OR v_existing.raw_sha256<>p_raw_sha256 OR v_existing.compressed_sha256<>p_compressed_sha256
  OR v_existing.object_path<>p_object_path
 ) THEN RAISE EXCEPTION 'MONTHLY_FACTOR_ARCHIVE_MANIFEST_CONFLICT'; END IF;

 INSERT INTO private.luna_monthly_factor_archive_manifest_v1(
  dataset_id,month_end,bucket_id,object_path,factor_row_count,rank_row_count,raw_bytes,compressed_bytes,
  factor_source_md5,rank_source_md5,raw_sha256,compressed_sha256,status,verified_at
 ) VALUES (
  p_dataset_id,p_month_end,p_bucket_id,p_object_path,p_factor_row_count,p_rank_row_count,p_raw_bytes,p_compressed_bytes,
  p_factor_source_md5,p_rank_source_md5,p_raw_sha256,p_compressed_sha256,'VERIFIED',now()
 )
 ON CONFLICT(dataset_id,month_end) DO UPDATE SET verified_at=excluded.verified_at,status='VERIFIED';

 RETURN jsonb_build_object('ok',true,'status','VERIFIED','month_end',p_month_end,
  'factor_row_count',p_factor_row_count,'rank_row_count',p_rank_row_count,
  'raw_bytes',p_raw_bytes,'compressed_bytes',p_compressed_bytes,
  'factor_source_md5',p_factor_source_md5,'rank_source_md5',p_rank_source_md5,
  'raw_sha256',p_raw_sha256,'compressed_sha256',p_compressed_sha256);
END;
$function$;

CREATE OR REPLACE FUNCTION public.luna_get_monthly_factor_archive_manifest_v1(p_dataset_id uuid,p_month_end date)
RETURNS jsonb
LANGUAGE sql
SECURITY DEFINER
SET search_path TO 'pg_catalog','private'
AS $function$
 SELECT coalesce(to_jsonb(m),'{}'::jsonb)
 FROM private.luna_monthly_factor_archive_manifest_v1 m
 WHERE dataset_id=p_dataset_id AND month_end=p_month_end;
$function$;

CREATE OR REPLACE FUNCTION public.luna_restore_monthly_factor_archive_page_v1(
 p_dataset_id uuid,p_month_end date,p_table_kind text,p_rows jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog','private'
AS $function$
DECLARE v_n integer;
BEGIN
 IF NOT EXISTS(
  SELECT 1 FROM private.luna_monthly_factor_archive_manifest_v1
  WHERE dataset_id=p_dataset_id AND month_end=p_month_end AND status='VERIFIED'
 ) THEN RAISE EXCEPTION 'VERIFIED_MONTHLY_FACTOR_ARCHIVE_REQUIRED'; END IF;
 IF jsonb_typeof(p_rows)<>'array' OR jsonb_array_length(p_rows)>500 THEN RAISE EXCEPTION 'RESTORE_PAGE_MUST_BE_ARRAY_MAX_500'; END IF;

 IF p_table_kind='FACTORS' THEN
  INSERT INTO private.luna_research_monthly_price_factors_v2
  SELECT * FROM jsonb_populate_recordset(NULL::private.luna_research_monthly_price_factors_v2,p_rows)
  ON CONFLICT(dataset_id,symbol,month_end) DO UPDATE SET
   observation_date=excluded.observation_date,available_at=excluded.available_at,
   close=excluded.close,adj_close=excluded.adj_close,mom1=excluded.mom1,mom3=excluded.mom3,
   mom6=excluded.mom6,mom12=excluded.mom12,high52_ratio=excluded.high52_ratio,
   vol20=excluded.vol20,maxdd60=excluded.maxdd60,avg_amount20=excluded.avg_amount20,
   source=excluded.source,feature_version=excluded.feature_version,
   is_pit_verified=excluded.is_pit_verified,updated_at=excluded.updated_at;
 ELSIF p_table_kind='RANKS' THEN
  INSERT INTO private.luna_research_factor_ranks_v2
  SELECT * FROM jsonb_populate_recordset(NULL::private.luna_research_factor_ranks_v2,p_rows)
  ON CONFLICT(dataset_id,symbol,month_end,rank_version) DO UPDATE SET
   observation_date=excluded.observation_date,adj_close=excluded.adj_close,
   r_mom1=excluded.r_mom1,r_mom3=excluded.r_mom3,r_mom6=excluded.r_mom6,r_mom12=excluded.r_mom12,
   r_high52_ratio=excluded.r_high52_ratio,r_vol20=excluded.r_vol20,r_maxdd60=excluded.r_maxdd60,
   r_avg_amount20=excluded.r_avg_amount20,source_feature_version=excluded.source_feature_version,
   created_at=excluded.created_at,forward_return=excluded.forward_return;
 ELSE RAISE EXCEPTION 'TABLE_KIND_MUST_BE_FACTORS_OR_RANKS';
 END IF;

 GET DIAGNOSTICS v_n=ROW_COUNT;
 RETURN jsonb_build_object('ok',true,'restored_rows',v_n,'table_kind',p_table_kind,'month_end',p_month_end);
END;
$function$;

CREATE OR REPLACE FUNCTION private.luna_assert_monthly_factor_archive_restored_v1(
 p_dataset_id uuid,p_start_month date,p_end_month date
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog','private'
AS $function$
BEGIN
 IF EXISTS (
  SELECT 1
  FROM private.luna_monthly_factor_archive_manifest_v1 m
  WHERE m.dataset_id=p_dataset_id AND m.month_end BETWEEN p_start_month AND p_end_month
    AND m.status='VERIFIED'
    AND (
      NOT EXISTS(SELECT 1 FROM private.luna_research_monthly_price_factors_v2 f
        WHERE f.dataset_id=m.dataset_id AND f.month_end=m.month_end)
      OR NOT EXISTS(SELECT 1 FROM private.luna_research_factor_ranks_v2 r
        WHERE r.dataset_id=m.dataset_id AND r.month_end=m.month_end)
    )
 ) THEN
  RAISE EXCEPTION 'ARCHIVED_RESEARCH_FACTOR_MONTHS_REQUIRE_RESTORE';
 END IF;
END;
$function$;

CREATE OR REPLACE FUNCTION private.luna_prune_monthly_factor_archive_v1(
 p_dataset_id uuid DEFAULT '1af83c59-a56f-461f-b03e-f3d04e67e384',
 p_before date DEFAULT '2026-06-01'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog','private'
AS $function$
DECLARE v_mismatch integer; v_factor_rows bigint; v_rank_rows bigint; v_months integer;
BEGIN
 IF p_before>date '2026-06-01' THEN RAISE EXCEPTION 'CUTOFF_MAY_NOT_ADVANCE_BEYOND_JUNE_2026'; END IF;
 IF EXISTS(SELECT 1 FROM private.luna_formula_eval_runs_v2 WHERE status IN ('QUEUED','RUNNING') AND formation_start<p_before) THEN
  RAISE EXCEPTION 'ACTIVE_STANDARD_FORMULA_RUN_USES_OLD_MONTHS';
 END IF;
 IF EXISTS(SELECT 1 FROM private.luna_formula_catalog_eval_runs_v2 WHERE status IN ('QUEUED','RUNNING') AND signal_start_month<p_before) THEN
  RAISE EXCEPTION 'ACTIVE_CATALOG_FORMULA_RUN_USES_OLD_MONTHS';
 END IF;

 SELECT count(*) INTO v_mismatch
 FROM (
  SELECT month_end,
   count(*) FILTER(WHERE kind='FACTORS') factor_count,
   count(*) FILTER(WHERE kind='RANKS') rank_count
  FROM (
   SELECT month_end,'FACTORS' kind FROM private.luna_research_monthly_price_factors_v2 WHERE dataset_id=p_dataset_id AND month_end<p_before
   UNION ALL
   SELECT month_end,'RANKS' kind FROM private.luna_research_factor_ranks_v2 WHERE dataset_id=p_dataset_id AND month_end<p_before
  ) z GROUP BY month_end
 ) src
 LEFT JOIN private.luna_monthly_factor_archive_manifest_v1 m
  ON m.dataset_id=p_dataset_id AND m.month_end=src.month_end AND m.status='VERIFIED'
  AND m.factor_row_count=src.factor_count AND m.rank_row_count=src.rank_count
 WHERE m.month_end IS NULL;

 IF v_mismatch>0 THEN RAISE EXCEPTION 'MONTHLY_FACTOR_ARCHIVE_COVERAGE_MISMATCH: % months',v_mismatch; END IF;

 SELECT count(*) INTO v_mismatch
 FROM (
  SELECT month_end,
    md5(coalesce(string_agg(to_jsonb(f)::text,E'\n' ORDER BY f.symbol),'')) md5
  FROM private.luna_research_monthly_price_factors_v2 f
  WHERE f.dataset_id=p_dataset_id AND f.month_end<p_before GROUP BY month_end
 ) src
 JOIN private.luna_monthly_factor_archive_manifest_v1 m ON m.dataset_id=p_dataset_id AND m.month_end=src.month_end
 WHERE m.status<>'VERIFIED' OR m.factor_source_md5<>src.md5;

 IF v_mismatch>0 THEN RAISE EXCEPTION 'MONTHLY_FACTOR_SOURCE_MD5_MISMATCH'; END IF;

 SELECT count(*) INTO v_mismatch
 FROM (
  SELECT month_end,
    md5(coalesce(string_agg(to_jsonb(r)::text,E'\n' ORDER BY r.symbol,r.rank_version),'')) md5
  FROM private.luna_research_factor_ranks_v2 r
  WHERE r.dataset_id=p_dataset_id AND r.month_end<p_before GROUP BY month_end
 ) src
 JOIN private.luna_monthly_factor_archive_manifest_v1 m ON m.dataset_id=p_dataset_id AND m.month_end=src.month_end
 WHERE m.status<>'VERIFIED' OR m.rank_source_md5<>src.md5;

 IF v_mismatch>0 THEN RAISE EXCEPTION 'MONTHLY_RANK_SOURCE_MD5_MISMATCH'; END IF;

 SELECT count(*) INTO v_months FROM private.luna_monthly_factor_archive_manifest_v1
 WHERE dataset_id=p_dataset_id AND month_end<p_before AND status='VERIFIED';

 DELETE FROM private.luna_research_monthly_price_factors_v2
 WHERE dataset_id=p_dataset_id AND month_end<p_before;
 GET DIAGNOSTICS v_factor_rows=ROW_COUNT;
 DELETE FROM private.luna_research_factor_ranks_v2
 WHERE dataset_id=p_dataset_id AND month_end<p_before;
 GET DIAGNOSTICS v_rank_rows=ROW_COUNT;

 RETURN jsonb_build_object('ok',true,'status','PRUNED_AFTER_VERIFIED_ARCHIVE',
  'months_archived',v_months,'factor_rows_pruned',v_factor_rows,'rank_rows_pruned',v_rank_rows,
  'cutoff_exclusive',p_before,'raw_research_prices_touched',false,'paper_tables_touched',false);
END;
$function$;

-- Keep the default evaluator from silently running against partially archived history.
CREATE OR REPLACE FUNCTION private.luna_start_formula_eval_run_v2(
 p_dataset_id uuid,p_formula_min integer DEFAULT 0,p_formula_max integer DEFAULT 2009,
 p_formation_start date DEFAULT '2021-10-01'::date,p_formation_end date DEFAULT '2026-08-01'::date,
 p_top_k integer DEFAULT 20,p_cost_bps numeric DEFAULT 20
)
RETURNS uuid
LANGUAGE plpgsql
SET search_path TO 'public','private'
AS $function$
DECLARE v_count integer; v_id uuid;
BEGIN
 IF p_dataset_id IS NULL THEN RAISE EXCEPTION 'DATASET_ID_REQUIRED'; END IF;
 IF p_formula_min<0 OR p_formula_max<p_formula_min THEN RAISE EXCEPTION 'INVALID_FORMULA_RANGE'; END IF;
 IF p_formation_start>p_formation_end OR extract(day from p_formation_start)<>1 OR extract(day from p_formation_end)<>1 THEN RAISE EXCEPTION 'FORMATION_RANGE_MUST_USE_FIRST_DAY_OF_MONTH'; END IF;
 IF p_top_k<1 OR p_top_k>100 THEN RAISE EXCEPTION 'TOP_K_MUST_BE_1_TO_100'; END IF;
 IF p_cost_bps<0 THEN RAISE EXCEPTION 'COST_BPS_MUST_BE_NONNEGATIVE'; END IF;

 PERFORM private.luna_assert_monthly_factor_archive_restored_v1(p_dataset_id,p_formation_start,(p_formation_end+interval '1 month')::date);

 SELECT count(*) INTO v_count FROM public.luna_research_formula_catalog_v2 WHERE formula_id BETWEEN p_formula_min AND p_formula_max;
 IF v_count<>p_formula_max-p_formula_min+1 THEN RAISE EXCEPTION 'FORMULA_CATALOG_RANGE_NOT_CONTIGUOUS'; END IF;
 IF (SELECT min(month_end) FROM private.luna_research_factor_ranks_v2 WHERE dataset_id=p_dataset_id AND rank_version='LUNA_FACTOR_RANKS_V2_20261014')>p_formation_start THEN RAISE EXCEPTION 'FACTOR_RANKS_START_COVERAGE_INCOMPLETE'; END IF;
 IF (SELECT max(month_end) FROM private.luna_research_factor_ranks_v2 WHERE dataset_id=p_dataset_id AND rank_version='LUNA_FACTOR_RANKS_V2_20261014')<p_formation_end THEN RAISE EXCEPTION 'FACTOR_RANKS_END_COVERAGE_INCOMPLETE'; END IF;

 INSERT INTO private.luna_formula_eval_runs_v2(
  dataset_id,feature_version,rank_version,formula_min,formula_max,formation_start,formation_end,
  top_k,cost_bps,status,total_formulas,completed_formulas,total_monthly_rows,research_only,pit_verified,holdout_certified,config,started_at
 ) VALUES(
  p_dataset_id,'LUNA_MONTHLY_FACTORS_V2_20261014','LUNA_FACTOR_RANKS_V2_20261014',
  p_formula_min,p_formula_max,p_formation_start,p_formation_end,p_top_k,p_cost_bps,
  'RUNNING',v_count,0,0,true,false,false,
  jsonb_build_object(
   'method','Cross-sectional percent ranks -> weighted sum -> top-K equal-weight basket',
   'entry_timing','Formation-month adjusted close to next calendar month adjusted close',
   'cost_model','net_return = gross_return - turnover * cost_bps / 10000',
   'price_source','YAHOO_FINANCE_CHART:1d','pit_verified',false,'holdout_certified',false,
   'selection_rule','Require exactly top_k valid forward returns; no rank K+1 substitution',
   'formula_weighting','Catalog weights applied to ascending percent-ranks; high composite score selected'
  ),now()
 ) RETURNING id INTO v_id;
 RETURN v_id;
END;
$function$;

REVOKE ALL ON FUNCTION public.luna_get_monthly_factor_archive_signature_v1(uuid,date) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.luna_list_monthly_factor_archive_months_v1(uuid,date) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.luna_export_monthly_factor_archive_page_v1(uuid,date,text,text,text,integer) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.luna_record_monthly_factor_archive_manifest_v1(uuid,date,text,text,bigint,bigint,bigint,bigint,text,text,text,text) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.luna_get_monthly_factor_archive_manifest_v1(uuid,date) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.luna_restore_monthly_factor_archive_page_v1(uuid,date,text,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.luna_get_monthly_factor_archive_signature_v1(uuid,date) TO service_role;
GRANT EXECUTE ON FUNCTION public.luna_list_monthly_factor_archive_months_v1(uuid,date) TO service_role;
GRANT EXECUTE ON FUNCTION public.luna_export_monthly_factor_archive_page_v1(uuid,date,text,text,text,integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.luna_record_monthly_factor_archive_manifest_v1(uuid,date,text,text,bigint,bigint,bigint,bigint,text,text,text,text) TO service_role;
GRANT EXECUTE ON FUNCTION public.luna_get_monthly_factor_archive_manifest_v1(uuid,date) TO service_role;
GRANT EXECUTE ON FUNCTION public.luna_restore_monthly_factor_archive_page_v1(uuid,date,text,jsonb) TO service_role;
REVOKE ALL ON FUNCTION private.luna_assert_monthly_factor_archive_restored_v1(uuid,date,date) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION private.luna_prune_monthly_factor_archive_v1(uuid,date) FROM PUBLIC,anon,authenticated;
