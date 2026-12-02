-- Versioned archive for the stale TopTrader M1 volume dataset.
-- The existing v1 archive contains an earlier 179,122-row snapshot for the same
-- session dates. Current source rows were subsequently re-ingested with different
-- row counts; keep both snapshots addressable and never overwrite the v1 manifest.
-- Only M1 volume bars are archived/pruned; raw daily prices and paper records are untouched.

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
RETURNS jsonb
LANGUAGE sql
SECURITY DEFINER
SET search_path TO 'pg_catalog','public'
AS $function$
  SELECT jsonb_build_object(
    'session_date',p_session_date,
    'row_count',count(*)::bigint,
    'source_md5',md5(coalesce(
      string_agg(to_jsonb(b)::text,E'\n' ORDER BY b.symbol,b.bar_start_utc),
      ''
    ))
  )
  FROM public.luna_toptrader_m1_volume_bars b
  WHERE b.session_date=p_session_date;
$function$;

CREATE OR REPLACE FUNCTION public.luna_list_m1_volume_archive_days_v2()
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

CREATE OR REPLACE FUNCTION public.luna_record_m1_volume_archive_manifest_v2(
  p_archive_batch text,
  p_session_date date,
  p_bucket_id text,
  p_object_path text,
  p_row_count bigint,
  p_raw_bytes bigint,
  p_compressed_bytes bigint,
  p_source_md5 text,
  p_raw_sha256 text,
  p_compressed_sha256 text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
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
    RAISE EXCEPTION 'ARCHIVE_SOURCE_SIGNATURE_MISMATCH: source rows %, archived rows %',
      v_signature->>'row_count',p_row_count;
  END IF;

  SELECT * INTO v_existing
  FROM private.luna_m1_volume_archive_manifest_v2
  WHERE archive_batch=p_archive_batch AND session_date=p_session_date;

  IF FOUND AND (
    v_existing.row_count<>p_row_count
    OR v_existing.source_md5<>p_source_md5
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
  ON CONFLICT(archive_batch,session_date) DO UPDATE SET
    verified_at=excluded.verified_at,
    status='VERIFIED';

  RETURN jsonb_build_object(
    'ok',true,'status','VERIFIED','archive_batch',p_archive_batch,
    'session_date',p_session_date,'row_count',p_row_count,
    'raw_bytes',p_raw_bytes,'compressed_bytes',p_compressed_bytes,
    'source_md5',p_source_md5,'raw_sha256',p_raw_sha256,
    'compressed_sha256',p_compressed_sha256
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.luna_get_m1_volume_archive_manifest_v2(
  p_archive_batch text,
  p_session_date date
)
RETURNS jsonb
LANGUAGE sql
SECURITY DEFINER
SET search_path TO 'pg_catalog','private'
AS $function$
  SELECT coalesce(to_jsonb(m),'{}'::jsonb)
  FROM private.luna_m1_volume_archive_manifest_v2 m
  WHERE m.archive_batch=p_archive_batch AND m.session_date=p_session_date;
$function$;

CREATE OR REPLACE FUNCTION private.luna_prune_m1_volume_bars_after_verified_archive_v2()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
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

  SELECT count(*),count(DISTINCT session_date)
    INTO v_source_rows,v_source_days
  FROM public.luna_toptrader_m1_volume_bars;

  SELECT coalesce(sum(row_count),0),count(*)
    INTO v_archived_rows,v_archived_days
  FROM private.luna_m1_volume_archive_manifest_v2
  WHERE archive_batch=v_archive_batch AND status='VERIFIED';

  IF v_source_rows=0 THEN
    RETURN jsonb_build_object('ok',true,'status','ALREADY_EMPTY','rows_pruned',0);
  END IF;

  IF v_source_rows<>v_archived_rows OR v_source_days<>v_archived_days THEN
    RAISE EXCEPTION 'ARCHIVE_COMPLETENESS_MISMATCH: source rows %, archived rows %, source days %, archived days %',
      v_source_rows,v_archived_rows,v_source_days,v_archived_days;
  END IF;

  SELECT count(*) INTO v_mismatch_count
  FROM (
    SELECT session_date,count(*)::bigint AS row_count,
      md5(coalesce(string_agg(to_jsonb(b)::text,E'\n' ORDER BY b.symbol,b.bar_start_utc),'')) AS source_md5
    FROM public.luna_toptrader_m1_volume_bars b
    GROUP BY session_date
  ) src
  LEFT JOIN private.luna_m1_volume_archive_manifest_v2 m
    ON m.archive_batch=v_archive_batch
   AND m.session_date=src.session_date
   AND m.status='VERIFIED'
   AND m.row_count=src.row_count
   AND m.source_md5=src.source_md5
  WHERE m.session_date IS NULL;

  IF v_mismatch_count>0 THEN
    RAISE EXCEPTION 'ARCHIVE_SOURCE_ROW_OR_HASH_MISMATCH: % session dates',v_mismatch_count;
  END IF;

  TRUNCATE TABLE public.luna_toptrader_m1_volume_bars;

  RETURN jsonb_build_object(
    'ok',true,'status','PRUNED_AFTER_VERIFIED_ARCHIVE',
    'archive_batch',v_archive_batch,
    'rows_pruned',v_source_rows,'session_days_archived',v_source_days,
    'archive_rows_verified',v_archived_rows,
    'paper_only',true,'orders_created',false,'live_orders_created',false
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.luna_prune_m1_volume_bars_after_verified_archive_v2()
RETURNS jsonb
LANGUAGE sql
SECURITY DEFINER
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

-- Pause only the optional M1 volume module until it returns current-date data
-- with >=200 provider-volume bars per symbol and sufficient 20-session coverage.
-- The 15-minute TOPTRADER_REALTIME market feed and shadow scheduler are untouched.
UPDATE cron.job
SET active=false
WHERE jobname IN (
  'luna-toptrader-m1-volume-ingest-every-2-minutes',
  'luna-toptrader-m1-volume-profile-after-close'
);
