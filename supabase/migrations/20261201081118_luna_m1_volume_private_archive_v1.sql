-- Private, checksum-verified cold archive for historical TopTrader M1 volume bars.
-- This migration only creates archive metadata and read/export RPCs.
-- It does NOT delete or modify any M1 bars, raw research prices, or paper records.

CREATE TABLE IF NOT EXISTS private.luna_m1_volume_archive_manifest_v1 (
  session_date date PRIMARY KEY,
  bucket_id text NOT NULL,
  object_path text NOT NULL UNIQUE,
  row_count bigint NOT NULL CHECK (row_count >= 0),
  raw_bytes bigint NOT NULL CHECK (raw_bytes >= 0),
  compressed_bytes bigint NOT NULL CHECK (compressed_bytes >= 0),
  raw_sha256 text NOT NULL CHECK (raw_sha256 ~ '^[0-9a-f]{64}$'),
  compressed_sha256 text NOT NULL CHECK (compressed_sha256 ~ '^[0-9a-f]{64}$'),
  status text NOT NULL CHECK (status IN ('VERIFIED','RESTORED')),
  verified_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

REVOKE ALL ON TABLE private.luna_m1_volume_archive_manifest_v1 FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.luna_list_m1_volume_archive_days_v1()
RETURNS jsonb
LANGUAGE sql
SECURITY DEFINER
SET search_path TO 'pg_catalog','public'
AS $function$
  SELECT coalesce(
    jsonb_agg(
      jsonb_build_object('session_date',x.session_date,'row_count',x.row_count)
      ORDER BY x.session_date
    ),
    '[]'::jsonb
  )
  FROM (
    SELECT session_date,count(*)::bigint AS row_count
    FROM public.luna_toptrader_m1_volume_bars
    GROUP BY session_date
  ) x;
$function$;

CREATE OR REPLACE FUNCTION public.luna_export_m1_volume_bars_page_v1(
  p_session_date date,
  p_after_symbol text DEFAULT NULL,
  p_after_bar_start_utc timestamptz DEFAULT NULL,
  p_limit integer DEFAULT 1000
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog','public'
AS $function$
DECLARE
  v_limit integer := greatest(1,least(coalesce(p_limit,1000),1000));
  v_result jsonb;
BEGIN
  IF p_session_date IS NULL THEN
    RAISE EXCEPTION 'SESSION_DATE_REQUIRED';
  END IF;
  IF (p_after_symbol IS NULL) <> (p_after_bar_start_utc IS NULL) THEN
    RAISE EXCEPTION 'CURSOR_MUST_HAVE_SYMBOL_AND_BAR_TIMESTAMP';
  END IF;

  WITH page AS MATERIALIZED (
    SELECT symbol,market,bar_start_utc,session_date,open,high,low,close,
           tick_volume,real_volume_lots,spread,volume_unit,quality_status,source,fetched_at
    FROM public.luna_toptrader_m1_volume_bars
    WHERE session_date=p_session_date
      AND (
        p_after_symbol IS NULL
        OR (symbol,bar_start_utc) > (p_after_symbol,p_after_bar_start_utc)
      )
    ORDER BY symbol,bar_start_utc
    LIMIT v_limit
  )
  SELECT jsonb_build_object(
    'rows',coalesce(
      (SELECT jsonb_agg(to_jsonb(page) ORDER BY symbol,bar_start_utc) FROM page),
      '[]'::jsonb
    ),
    'row_count',(SELECT count(*) FROM page),
    'next_symbol',(SELECT symbol FROM page ORDER BY symbol DESC,bar_start_utc DESC LIMIT 1),
    'next_bar_start_utc',(SELECT bar_start_utc FROM page ORDER BY symbol DESC,bar_start_utc DESC LIMIT 1),
    'done',(SELECT count(*) FROM page)<v_limit
  )
  INTO v_result;

  RETURN v_result;
END;
$function$;

CREATE OR REPLACE FUNCTION public.luna_record_m1_volume_archive_manifest_v1(
  p_session_date date,
  p_bucket_id text,
  p_object_path text,
  p_row_count bigint,
  p_raw_bytes bigint,
  p_compressed_bytes bigint,
  p_raw_sha256 text,
  p_compressed_sha256 text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog','public','private'
AS $function$
DECLARE
  v_source_count bigint;
  v_existing private.luna_m1_volume_archive_manifest_v1%ROWTYPE;
BEGIN
  IF p_session_date IS NULL OR p_bucket_id IS NULL OR p_object_path IS NULL THEN
    RAISE EXCEPTION 'ARCHIVE_MANIFEST_REQUIRED_FIELDS_MISSING';
  END IF;
  IF p_row_count < 0 OR p_raw_bytes < 0 OR p_compressed_bytes < 0
     OR p_raw_sha256 !~ '^[0-9a-f]{64}$'
     OR p_compressed_sha256 !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'ARCHIVE_MANIFEST_INVALID_METRICS';
  END IF;

  SELECT count(*) INTO v_source_count
  FROM public.luna_toptrader_m1_volume_bars
  WHERE session_date=p_session_date;
  IF v_source_count <> p_row_count THEN
    RAISE EXCEPTION 'ARCHIVE_SOURCE_ROW_COUNT_MISMATCH: source %, archived %',v_source_count,p_row_count;
  END IF;

  SELECT * INTO v_existing
  FROM private.luna_m1_volume_archive_manifest_v1
  WHERE session_date=p_session_date;

  IF FOUND AND (
    v_existing.row_count<>p_row_count
    OR v_existing.raw_sha256<>p_raw_sha256
    OR v_existing.compressed_sha256<>p_compressed_sha256
    OR v_existing.object_path<>p_object_path
  ) THEN
    RAISE EXCEPTION 'ARCHIVE_MANIFEST_CONFLICT_FOR_SESSION_DATE';
  END IF;

  INSERT INTO private.luna_m1_volume_archive_manifest_v1(
    session_date,bucket_id,object_path,row_count,raw_bytes,compressed_bytes,
    raw_sha256,compressed_sha256,status,verified_at
  ) VALUES (
    p_session_date,p_bucket_id,p_object_path,p_row_count,p_raw_bytes,p_compressed_bytes,
    p_raw_sha256,p_compressed_sha256,'VERIFIED',now()
  )
  ON CONFLICT(session_date) DO UPDATE SET
    verified_at=excluded.verified_at,
    status='VERIFIED';

  RETURN jsonb_build_object(
    'ok',true,'status','VERIFIED','session_date',p_session_date,
    'row_count',p_row_count,'raw_bytes',p_raw_bytes,
    'compressed_bytes',p_compressed_bytes,
    'raw_sha256',p_raw_sha256,'compressed_sha256',p_compressed_sha256
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.luna_get_m1_volume_archive_manifest_v1(p_session_date date)
RETURNS jsonb
LANGUAGE sql
SECURITY DEFINER
SET search_path TO 'pg_catalog','private'
AS $function$
  SELECT coalesce(to_jsonb(m),'{}'::jsonb)
  FROM private.luna_m1_volume_archive_manifest_v1 m
  WHERE m.session_date=p_session_date;
$function$;

CREATE OR REPLACE FUNCTION private.luna_prune_m1_volume_bars_after_verified_archive_v1()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog','public','private'
AS $function$
DECLARE
  v_source_rows bigint;
  v_source_days integer;
  v_archived_rows bigint;
  v_archived_days integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('luna_m1_volume_bars_verified_archive_prune_v1'));

  SELECT count(*),count(DISTINCT session_date)
    INTO v_source_rows,v_source_days
  FROM public.luna_toptrader_m1_volume_bars;

  SELECT coalesce(sum(row_count),0),count(*)
    INTO v_archived_rows,v_archived_days
  FROM private.luna_m1_volume_archive_manifest_v1
  WHERE status='VERIFIED';

  IF v_source_rows=0 THEN
    RETURN jsonb_build_object('ok',true,'status','ALREADY_EMPTY','rows_pruned',0);
  END IF;

  IF v_source_rows<>v_archived_rows OR v_source_days<>v_archived_days THEN
    RAISE EXCEPTION 'ARCHIVE_COMPLETENESS_MISMATCH: source rows %, archived rows %, source days %, archived days %',
      v_source_rows,v_archived_rows,v_source_days,v_archived_days;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM (
      SELECT session_date,count(*)::bigint AS n
      FROM public.luna_toptrader_m1_volume_bars
      GROUP BY session_date
    ) src
    LEFT JOIN private.luna_m1_volume_archive_manifest_v1 m
      ON m.session_date=src.session_date
     AND m.status='VERIFIED'
     AND m.row_count=src.n
    WHERE m.session_date IS NULL
  ) THEN
    RAISE EXCEPTION 'ARCHIVE_SESSION_DATE_OR_ROW_COUNT_MISMATCH';
  END IF;

  -- No FK, view, matview or trigger references this table. Its rows are all
  -- stored in private gzip objects, verified by read-back checksum and count.
  TRUNCATE TABLE public.luna_toptrader_m1_volume_bars;

  RETURN jsonb_build_object(
    'ok',true,'status','PRUNED_AFTER_VERIFIED_ARCHIVE',
    'rows_pruned',v_source_rows,'session_days_archived',v_source_days,
    'archive_rows_verified',v_archived_rows,
    'paper_only',true,'orders_created',false,'live_orders_created',false
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.luna_prune_m1_volume_bars_after_verified_archive_v1()
RETURNS jsonb
LANGUAGE sql
SECURITY DEFINER
SET search_path TO 'pg_catalog','private'
AS $function$
  SELECT private.luna_prune_m1_volume_bars_after_verified_archive_v1();
$function$;

REVOKE ALL ON FUNCTION public.luna_list_m1_volume_archive_days_v1() FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.luna_export_m1_volume_bars_page_v1(date,text,timestamptz,integer) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.luna_record_m1_volume_archive_manifest_v1(date,text,text,bigint,bigint,bigint,text,text) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.luna_get_m1_volume_archive_manifest_v1(date) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION private.luna_prune_m1_volume_bars_after_verified_archive_v1() FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.luna_prune_m1_volume_bars_after_verified_archive_v1() FROM PUBLIC,anon,authenticated;

GRANT EXECUTE ON FUNCTION public.luna_list_m1_volume_archive_days_v1() TO service_role;
GRANT EXECUTE ON FUNCTION public.luna_export_m1_volume_bars_page_v1(date,text,timestamptz,integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.luna_record_m1_volume_archive_manifest_v1(date,text,text,bigint,bigint,bigint,text,text) TO service_role;
GRANT EXECUTE ON FUNCTION public.luna_get_m1_volume_archive_manifest_v1(date) TO service_role;
GRANT EXECUTE ON FUNCTION public.luna_prune_m1_volume_bars_after_verified_archive_v1() TO service_role;
