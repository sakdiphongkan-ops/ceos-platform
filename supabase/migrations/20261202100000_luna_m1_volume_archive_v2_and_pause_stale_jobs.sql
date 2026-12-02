-- Versioned archive for the stale TopTrader M1 volume dataset.
-- The older v1 archive contains a larger, earlier snapshot for overlapping dates.
-- This v2 archive is versioned and records a deterministic source fingerprint so
-- the exact current dataset can be pruned without overwriting the v1 archive.
-- Only public.luna_toptrader_m1_volume_bars can be pruned by this migration.

CREATE TABLE IF NOT EXISTS private.luna_module_controls_v1 (
  module_key text PRIMARY KEY,
  enabled boolean NOT NULL DEFAULT false,
  reason text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON TABLE private.luna_module_controls_v1 FROM PUBLIC,anon,authenticated;
INSERT INTO private.luna_module_controls_v1(module_key,enabled,reason)
VALUES(
 'toptrader_m1_volume_module',
 false,
 'Paused 2026-12-02: latest M1 bar date 2026-10-28; no current-date bars; SESSION profile requires >=200 bars and COMPOSITE requires >=15 of 20 sessions. Re-enable only after provider freshness/coverage validation.'
)
ON CONFLICT(module_key) DO UPDATE SET
 enabled=false,reason=excluded.reason,updated_at=now();

CREATE OR REPLACE FUNCTION private.luna_trigger_toptrader_m1_volume_ingest(p_payload jsonb DEFAULT '{}'::jsonb)
 RETURNS bigint
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'private', 'net', 'pg_temp'
AS $function$
declare
  v_secret text;
  v_request_id bigint;
  v_module_enabled boolean;
begin
  SELECT enabled INTO v_module_enabled FROM private.luna_module_controls_v1 WHERE module_key='toptrader_m1_volume_module';
  IF coalesce(v_module_enabled,false) IS NOT TRUE THEN RETURN NULL; END IF;

  -- LUNA_STORAGE_GOVERNOR_GUARD_V1
  IF coalesce((private.luna_storage_status_v1()->>'research_writes_allowed')::boolean,false) IS NOT TRUE THEN
    RETURN NULL;
  END IF;

  select secret into v_secret
  from private.luna_scheduler_secrets
  where name = 'tradingview_ingest';

  if v_secret is null then
    raise exception 'LUNA scheduler secret missing';
  end if;

  select net.http_post(
    'https://wigzicwgcsrhdummrbjx.supabase.co/functions/v1/luna-toptrader-m1-volume-ingest',
    coalesce(p_payload, '{}'::jsonb),
    '{}'::jsonb,
    jsonb_build_object('Content-Type', 'application/json', 'x-luna-scheduler', v_secret),
    30000
  ) into v_request_id;

  return v_request_id;
end;
$function$
;

CREATE OR REPLACE FUNCTION private.luna_refresh_toptrader_m1_volume_profiles_after_close()
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'private', 'pg_temp'
AS $function$
DECLARE
  v_trade_date date := (now() AT TIME ZONE 'Asia/Bangkok')::date;
  v_now_local time := (now() AT TIME ZONE 'Asia/Bangkok')::time;
  r record;
  v_latest_date date;
  v_result jsonb;
  v_processed integer := 0;
  v_skipped_no_current_data integer := 0;
  v_ready integer := 0;
  v_blocked integer := 0;
  v_errors integer := 0;
  v_results jsonb := '[]'::jsonb;
  v_method text;
  v_scope text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM private.luna_module_controls_v1 WHERE module_key='toptrader_m1_volume_module' AND enabled IS TRUE) THEN
    RETURN jsonb_build_object('ok',true,'status','PAUSED_MODULE_CONTROL','reason','M1_VOLUME_FEED_NOT_CURRENT_OR_PROFILE_QUALITY_GATE_NOT_MET','no_orders_created',true,'execution_permitted',false);
  END IF;

  -- LUNA_STORAGE_GOVERNOR_GUARD_V1
  IF coalesce((private.luna_storage_status_v1()->>'research_writes_allowed')::boolean,false) IS NOT TRUE THEN
    RETURN jsonb_build_object('ok',false,'status','BLOCKED_STORAGE_GOVERNOR','reason','RESEARCH_STORAGE_CAPACITY_EXCEEDED','storage',private.luna_storage_status_v1(),'paper_only',true,'orders_created',false,'live_orders_created',false);
  END IF;

  IF NOT public.luna_is_set_trading_day(v_trade_date) OR v_now_local < time '16:45' THEN
    RETURN jsonb_build_object(
      'ok', true, 'status', 'OUTSIDE_PROFILE_WINDOW',
      'trade_date', v_trade_date, 'local_time', v_now_local,
      'processed', 0, 'no_orders_created', true, 'execution_permitted', false
    );
  END IF;

  FOR r IN
    SELECT symbol, market, tick_rule
    FROM public.luna_m1_volume_profile_symbol_rules
    WHERE enabled = true
      AND classification_status = 'VERIFIED'
      AND tick_rule IS NOT NULL
    ORDER BY symbol
  LOOP
    SELECT max(session_date) INTO v_latest_date
    FROM public.luna_toptrader_m1_volume_bars
    WHERE symbol = r.symbol
      AND quality_status = 'PROVIDER_FIELDS_PRESENT'
      AND real_volume_lots > 0;

    IF v_latest_date IS DISTINCT FROM v_trade_date THEN
      v_skipped_no_current_data := v_skipped_no_current_data + 1;
      CONTINUE;
    END IF;

    v_processed := v_processed + 1;
    FOREACH v_method IN ARRAY ARRAY['CLOSE_ASSIGNMENT','UNIFORM_OHLC_RANGE'] LOOP
      FOREACH v_scope IN ARRAY ARRAY['SESSION','COMPOSITE'] LOOP
        BEGIN
          v_result := private.luna_upsert_m1_volume_profile(
            r.symbol, v_trade_date, v_scope, v_method, r.tick_rule,
            CASE WHEN v_scope='SESSION' THEN 1 ELSE 20 END,
            200, 0.70
          );
          IF v_result->>'quality_status' = 'READY' THEN
            v_ready := v_ready + 1;
          ELSE
            v_blocked := v_blocked + 1;
          END IF;
          IF jsonb_array_length(v_results) < 50 THEN
            v_results := v_results || jsonb_build_array(v_result);
          END IF;
        EXCEPTION WHEN OTHERS THEN
          v_errors := v_errors + 1;
          IF jsonb_array_length(v_results) < 50 THEN
            v_results := v_results || jsonb_build_array(jsonb_build_object(
              'symbol',r.symbol,'scope',v_scope,'method',v_method,
              'quality_status','ERROR','error_code',SQLSTATE,
              'no_orders_created',true,'execution_permitted',false
            ));
          END IF;
        END;
      END LOOP;
    END LOOP;
  END LOOP;

  RETURN jsonb_build_object(
    'ok', v_errors = 0,
    'status', CASE WHEN v_errors > 0 THEN 'PARTIAL' WHEN v_processed = 0 THEN 'NO_CURRENT_M1_DATA' ELSE 'COMPLETED' END,
    'trade_date', v_trade_date,
    'rules_enabled', (SELECT count(*) FROM public.luna_m1_volume_profile_symbol_rules WHERE enabled=true),
    'symbols_processed', v_processed,
    'symbols_skipped_no_current_data', v_skipped_no_current_data,
    'profiles_ready', v_ready,
    'profiles_blocked', v_blocked,
    'errors', v_errors,
    'results', v_results,
    'no_orders_created', true,
    'execution_permitted', false
  );
END;
$function$
;

CREATE TABLE IF NOT EXISTS private.luna_m1_volume_archive_manifest_v2 (
  archive_batch text NOT NULL,
  session_date date NOT NULL,
  bucket_id text NOT NULL,
  object_path text NOT NULL UNIQUE,
  row_count bigint NOT NULL CHECK (row_count >= 0),
  raw_bytes bigint NOT NULL CHECK (raw_bytes >= 0),
  compressed_bytes bigint NOT NULL CHECK (compressed_bytes >= 0),
  source_md5 text NOT NULL CHECK (source_md5 ~ '^[0-9a-f]{32}$'),
  raw_sha256 text NOT NULL CHECK (raw_sha256 ~ '^[0-9a-f]{64}$'),
  compressed_sha256 text NOT NULL CHECK (compressed_sha256 ~ '^[0-9a-f]{64}$'),
  status text NOT NULL CHECK (status IN ('VERIFIED','RESTORED')),
  verified_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (archive_batch,session_date)
);
REVOKE ALL ON TABLE private.luna_m1_volume_archive_manifest_v2 FROM PUBLIC,anon,authenticated;

CREATE OR REPLACE FUNCTION public.luna_get_m1_volume_archive_source_signature_v2(p_session_date date)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER
SET search_path TO 'pg_catalog','public'
AS $function$
  SELECT jsonb_build_object(
    'session_date',p_session_date,
    'row_count',count(*)::bigint,
    'source_md5',md5(coalesce(
      string_agg(to_jsonb(b)::text,E'\n' ORDER BY b.symbol,b.bar_start_utc),''
    ))
  )
  FROM public.luna_toptrader_m1_volume_bars b
  WHERE b.session_date=p_session_date;
$function$;

CREATE OR REPLACE FUNCTION public.luna_list_m1_volume_archive_days_v2()
RETURNS jsonb LANGUAGE sql SECURITY DEFINER
SET search_path TO 'pg_catalog','public'
AS $function$
  SELECT coalesce(jsonb_agg(jsonb_build_object('session_date',x.session_date,'row_count',x.row_count) ORDER BY x.session_date),'[]'::jsonb)
  FROM (
    SELECT session_date,count(*)::bigint AS row_count
    FROM public.luna_toptrader_m1_volume_bars GROUP BY session_date
  ) x;
$function$;

CREATE OR REPLACE FUNCTION public.luna_record_m1_volume_archive_manifest_v2(
  p_archive_batch text,p_session_date date,p_bucket_id text,p_object_path text,
  p_row_count bigint,p_raw_bytes bigint,p_compressed_bytes bigint,
  p_source_md5 text,p_raw_sha256 text,p_compressed_sha256 text
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'pg_catalog','public','private'
AS $function$
DECLARE
  v_signature jsonb;
  v_existing private.luna_m1_volume_archive_manifest_v2%ROWTYPE;
BEGIN
  IF p_archive_batch IS NULL OR p_session_date IS NULL OR p_bucket_id IS NULL OR p_object_path IS NULL THEN
    RAISE EXCEPTION 'ARCHIVE_MANIFEST_REQUIRED_FIELDS_MISSING';
  END IF;
  IF p_row_count < 0 OR p_raw_bytes < 0 OR p_compressed_bytes < 0
     OR p_source_md5 !~ '^[0-9a-f]{32}$'
     OR p_raw_sha256 !~ '^[0-9a-f]{64}$'
     OR p_compressed_sha256 !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'ARCHIVE_MANIFEST_INVALID_METRICS';
  END IF;

  v_signature := public.luna_get_m1_volume_archive_source_signature_v2(p_session_date);
  IF (v_signature->>'row_count')::bigint <> p_row_count
     OR v_signature->>'source_md5' <> p_source_md5 THEN
    RAISE EXCEPTION 'ARCHIVE_SOURCE_SIGNATURE_MISMATCH';
  END IF;

  SELECT * INTO v_existing FROM private.luna_m1_volume_archive_manifest_v2
  WHERE archive_batch=p_archive_batch AND session_date=p_session_date;

  IF FOUND AND (
    v_existing.row_count<>p_row_count OR v_existing.source_md5<>p_source_md5
    OR v_existing.raw_sha256<>p_raw_sha256
    OR v_existing.compressed_sha256<>p_compressed_sha256
    OR v_existing.object_path<>p_object_path
  ) THEN
    RAISE EXCEPTION 'ARCHIVE_MANIFEST_CONFLICT_FOR_BATCH_AND_SESSION';
  END IF;

  INSERT INTO private.luna_m1_volume_archive_manifest_v2(
    archive_batch,session_date,bucket_id,object_path,row_count,raw_bytes,compressed_bytes,
    source_md5,raw_sha256,compressed_sha256,status,verified_at
  ) VALUES (
    p_archive_batch,p_session_date,p_bucket_id,p_object_path,p_row_count,p_raw_bytes,p_compressed_bytes,
    p_source_md5,p_raw_sha256,p_compressed_sha256,'VERIFIED',now()
  )
  ON CONFLICT(archive_batch,session_date) DO UPDATE SET verified_at=excluded.verified_at,status='VERIFIED';

  RETURN jsonb_build_object('ok',true,'status','VERIFIED','archive_batch',p_archive_batch,
    'session_date',p_session_date,'row_count',p_row_count,'raw_bytes',p_raw_bytes,
    'compressed_bytes',p_compressed_bytes,'source_md5',p_source_md5,
    'raw_sha256',p_raw_sha256,'compressed_sha256',p_compressed_sha256);
END;
$function$;

CREATE OR REPLACE FUNCTION public.luna_get_m1_volume_archive_manifest_v2(p_archive_batch text,p_session_date date)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER
SET search_path TO 'pg_catalog','private'
AS $function$
  SELECT coalesce(to_jsonb(m),'{}'::jsonb)
  FROM private.luna_m1_volume_archive_manifest_v2 m
  WHERE m.archive_batch=p_archive_batch AND m.session_date=p_session_date;
$function$;

CREATE OR REPLACE FUNCTION private.luna_prune_m1_volume_bars_after_verified_archive_v2()
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'pg_catalog','public','private'
AS $function$
DECLARE
  v_archive_batch constant text := 'M1_VOLUME_BARS_STALE_V2_20261202';
  v_source_rows bigint;
  v_source_days integer;
  v_archived_rows bigint;
  v_archived_days integer;
  v_mismatch_count integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('luna_m1_volume_bars_verified_archive_prune_v2'));

  SELECT count(*),count(DISTINCT session_date) INTO v_source_rows,v_source_days
  FROM public.luna_toptrader_m1_volume_bars;

  SELECT coalesce(sum(row_count),0),count(*) INTO v_archived_rows,v_archived_days
  FROM private.luna_m1_volume_archive_manifest_v2
  WHERE archive_batch=v_archive_batch AND status='VERIFIED';

  IF v_source_rows=0 THEN RETURN jsonb_build_object('ok',true,'status','ALREADY_EMPTY','rows_pruned',0); END IF;
  IF v_source_rows<>v_archived_rows OR v_source_days<>v_archived_days THEN
    RAISE EXCEPTION 'ARCHIVE_COMPLETENESS_MISMATCH: source rows %, archived rows %, source days %, archived days %',
      v_source_rows,v_archived_rows,v_source_days,v_archived_days;
  END IF;

  SELECT count(*) INTO v_mismatch_count
  FROM (
    SELECT session_date,count(*)::bigint row_count,
      md5(coalesce(string_agg(to_jsonb(b)::text,E'\n' ORDER BY b.symbol,b.bar_start_utc),'')) source_md5
    FROM public.luna_toptrader_m1_volume_bars b GROUP BY session_date
  ) src
  LEFT JOIN private.luna_m1_volume_archive_manifest_v2 m
    ON m.archive_batch=v_archive_batch AND m.session_date=src.session_date
   AND m.status='VERIFIED' AND m.row_count=src.row_count AND m.source_md5=src.source_md5
  WHERE m.session_date IS NULL;

  IF v_mismatch_count>0 THEN RAISE EXCEPTION 'ARCHIVE_SOURCE_ROW_OR_HASH_MISMATCH: % session dates',v_mismatch_count; END IF;

  TRUNCATE TABLE public.luna_toptrader_m1_volume_bars;
  RETURN jsonb_build_object('ok',true,'status','PRUNED_AFTER_VERIFIED_ARCHIVE',
    'archive_batch',v_archive_batch,'rows_pruned',v_source_rows,
    'session_days_archived',v_source_days,'archive_rows_verified',v_archived_rows,
    'paper_only',true,'orders_created',false,'live_orders_created',false);
END;
$function$;

CREATE OR REPLACE FUNCTION public.luna_prune_m1_volume_bars_after_verified_archive_v2()
RETURNS jsonb LANGUAGE sql SECURITY DEFINER
SET search_path TO 'pg_catalog','private'
AS $function$
  SELECT private.luna_prune_m1_volume_bars_after_verified_archive_v2();
$function$;

REVOKE ALL ON FUNCTION public.luna_get_m1_volume_archive_source_signature_v2(date) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.luna_list_m1_volume_archive_days_v2() FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.luna_record_m1_volume_archive_manifest_v2(text,date,text,text,bigint,bigint,bigint,text,text,text) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.luna_get_m1_volume_archive_manifest_v2(text,date) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION private.luna_prune_m1_volume_bars_after_verified_archive_v2() FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.luna_prune_m1_volume_bars_after_verified_archive_v2() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.luna_get_m1_volume_archive_source_signature_v2(date) TO service_role;
GRANT EXECUTE ON FUNCTION public.luna_list_m1_volume_archive_days_v2() TO service_role;
GRANT EXECUTE ON FUNCTION public.luna_record_m1_volume_archive_manifest_v2(text,date,text,text,bigint,bigint,bigint,text,text,text) TO service_role;
GRANT EXECUTE ON FUNCTION public.luna_get_m1_volume_archive_manifest_v2(text,date) TO service_role;
GRANT EXECUTE ON FUNCTION public.luna_prune_m1_volume_bars_after_verified_archive_v2() TO service_role;

COMMENT ON TABLE private.luna_module_controls_v1 IS 'Explicit feature flags for optional LUNA modules; M1 volume module disabled until current-date provider quality criteria pass.';
COMMENT ON TABLE private.luna_m1_volume_archive_manifest_v2 IS 'Versioned M1 archive manifest, independent of earlier v1 snapshots; records source fingerprint and object checksums.';
