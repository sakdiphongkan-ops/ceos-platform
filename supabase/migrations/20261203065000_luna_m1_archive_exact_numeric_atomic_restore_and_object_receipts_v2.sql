-- Exact-payload M1 archive, atomic restore, object-readback receipts and serialized prune.
-- All archive content remains in the existing private Supabase Storage bucket.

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
    -- Preserve PostgreSQL numeric text exactly. Do not parse numeric fields into JS Number.
    'rows_ndjson',coalesce(
      (SELECT string_agg(to_jsonb(page)::text,E'\n' ORDER BY symbol,bar_start_utc) FROM page),
      ''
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

CREATE OR REPLACE FUNCTION public.luna_validate_m1_volume_archive_payload_v2(
  p_archive_batch text,
  p_session_date date,
  p_rows_ndjson text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog','public','private','pg_temp'
AS $function$
DECLARE
  v_clean text;
  v_payload jsonb;
  v_payload_rows bigint;
  v_payload_md5 text;
  v_current jsonb;
  v_expected_rows bigint;
  v_expected_md5 text;
  v_manifest private.luna_m1_volume_archive_manifest_v2%ROWTYPE;
  v_typed_rows bigint;
BEGIN
  IF p_archive_batch IS NULL OR p_session_date IS NULL OR p_rows_ndjson IS NULL THEN
    RAISE EXCEPTION 'ARCHIVE_PAYLOAD_REQUIRED_FIELDS_MISSING';
  END IF;

  v_clean := regexp_replace(p_rows_ndjson,E'\n+$','');
  IF length(v_clean)=0 THEN
    RAISE EXCEPTION 'ARCHIVE_PAYLOAD_EMPTY';
  END IF;

  v_payload := ('[' || replace(v_clean,E'\n',',') || ']')::jsonb;
  IF jsonb_typeof(v_payload)<>'array' OR jsonb_array_length(v_payload)=0 THEN
    RAISE EXCEPTION 'ARCHIVE_PAYLOAD_NOT_A_NONEMPTY_JSON_ARRAY';
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(v_payload) e(value)
    WHERE jsonb_typeof(e.value)<>'object'
  ) THEN
    RAISE EXCEPTION 'ARCHIVE_PAYLOAD_ROW_NOT_OBJECT';
  END IF;

  v_payload_rows := jsonb_array_length(v_payload);
  v_payload_md5 := md5(v_clean);

  -- Validate every row against the real target column types, including numeric precision.
  SELECT count(*)::bigint
    INTO v_typed_rows
  FROM jsonb_populate_recordset(NULL::public.luna_toptrader_m1_volume_bars,v_payload) r
  WHERE r.session_date=p_session_date
    AND r.symbol IS NOT NULL
    AND r.bar_start_utc IS NOT NULL;

  IF v_typed_rows<>v_payload_rows THEN
    RAISE EXCEPTION 'ARCHIVE_PAYLOAD_TYPED_ROW_OR_SESSION_DATE_MISMATCH';
  END IF;

  v_current := public.luna_get_m1_volume_archive_source_signature_v2(p_session_date);
  v_expected_rows := coalesce((v_current->>'row_count')::bigint,0);
  v_expected_md5 := v_current->>'source_md5';

  IF v_expected_rows=0 THEN
    SELECT * INTO v_manifest
    FROM private.luna_m1_volume_archive_manifest_v2
    WHERE archive_batch=p_archive_batch
      AND session_date=p_session_date
      AND status='VERIFIED';

    IF NOT FOUND THEN
      RAISE EXCEPTION 'ARCHIVE_PAYLOAD_SOURCE_EMPTY_AND_VERIFIED_MANIFEST_MISSING';
    END IF;
    v_expected_rows := v_manifest.row_count;
    v_expected_md5 := v_manifest.source_md5;
  END IF;

  IF v_payload_rows<>v_expected_rows OR v_payload_md5 IS DISTINCT FROM v_expected_md5 THEN
    RAISE EXCEPTION
      'ARCHIVE_PAYLOAD_SOURCE_SIGNATURE_MISMATCH: payload rows %, expected rows %, payload md5 %, expected md5 %',
      v_payload_rows,v_expected_rows,v_payload_md5,v_expected_md5;
  END IF;

  RETURN jsonb_build_object(
    'ok',true,
    'status','PAYLOAD_MATCHES_SOURCE_SIGNATURE',
    'archive_batch',p_archive_batch,
    'session_date',p_session_date,
    'row_count',v_payload_rows,
    'payload_md5',v_payload_md5,
    'expected_md5',v_expected_md5
  );
END;
$function$;

CREATE TABLE IF NOT EXISTS private.luna_m1_volume_archive_object_verifications_v2 (
  archive_batch text NOT NULL,
  session_date date NOT NULL,
  object_path text NOT NULL,
  row_count bigint NOT NULL,
  raw_bytes bigint NOT NULL,
  compressed_bytes bigint NOT NULL,
  source_md5 text NOT NULL,
  raw_sha256 text NOT NULL,
  compressed_sha256 text NOT NULL,
  verifier text NOT NULL DEFAULT 'luna-m1-volume-archive-edge',
  verified_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(archive_batch,session_date)
);

CREATE OR REPLACE FUNCTION public.luna_record_m1_volume_archive_object_verification_v2(
  p_archive_batch text,
  p_session_date date,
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
  v_manifest private.luna_m1_volume_archive_manifest_v2%ROWTYPE;
BEGIN
  SELECT * INTO v_manifest
  FROM private.luna_m1_volume_archive_manifest_v2
  WHERE archive_batch=p_archive_batch
    AND session_date=p_session_date
    AND status='VERIFIED';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'VERIFIED_ARCHIVE_MANIFEST_REQUIRED_FOR_OBJECT_RECEIPT';
  END IF;

  IF v_manifest.object_path IS DISTINCT FROM p_object_path
     OR v_manifest.row_count IS DISTINCT FROM p_row_count
     OR v_manifest.raw_bytes IS DISTINCT FROM p_raw_bytes
     OR v_manifest.compressed_bytes IS DISTINCT FROM p_compressed_bytes
     OR v_manifest.source_md5 IS DISTINCT FROM p_source_md5
     OR v_manifest.raw_sha256 IS DISTINCT FROM p_raw_sha256
     OR v_manifest.compressed_sha256 IS DISTINCT FROM p_compressed_sha256 THEN
    RAISE EXCEPTION 'ARCHIVE_OBJECT_READBACK_RECEIPT_DOES_NOT_MATCH_VERIFIED_MANIFEST';
  END IF;

  INSERT INTO private.luna_m1_volume_archive_object_verifications_v2(
    archive_batch,session_date,object_path,row_count,raw_bytes,compressed_bytes,
    source_md5,raw_sha256,compressed_sha256,verifier,verified_at
  ) VALUES (
    p_archive_batch,p_session_date,p_object_path,p_row_count,p_raw_bytes,p_compressed_bytes,
    p_source_md5,p_raw_sha256,p_compressed_sha256,'luna-m1-volume-archive-edge-v5',now()
  )
  ON CONFLICT(archive_batch,session_date) DO UPDATE SET
    object_path=excluded.object_path,
    row_count=excluded.row_count,
    raw_bytes=excluded.raw_bytes,
    compressed_bytes=excluded.compressed_bytes,
    source_md5=excluded.source_md5,
    raw_sha256=excluded.raw_sha256,
    compressed_sha256=excluded.compressed_sha256,
    verifier=excluded.verifier,
    verified_at=excluded.verified_at;

  RETURN jsonb_build_object(
    'ok',true,'status','OBJECT_READBACK_VERIFIED',
    'archive_batch',p_archive_batch,'session_date',p_session_date,'verified_at',now()
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.luna_restore_m1_volume_archive_rows_v2(
  p_archive_batch text,
  p_session_date date,
  p_rows_ndjson text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog','public','private','pg_temp'
AS $function$
DECLARE
  v_manifest private.luna_m1_volume_archive_manifest_v2%ROWTYPE;
  v_clean text;
  v_payload jsonb;
  v_target jsonb;
  v_rows bigint;
  v_stage_md5 text;
  v_target_rows bigint;
  v_target_md5 text;
  v_after jsonb;
  v_inserted bigint := 0;
BEGIN
  IF p_archive_batch IS NULL OR p_session_date IS NULL OR p_rows_ndjson IS NULL THEN
    RAISE EXCEPTION 'RESTORE_REQUIRED_FIELDS_MISSING';
  END IF;

  -- Serialize restore against concurrent inserts/updates before checking the target.
  LOCK TABLE public.luna_toptrader_m1_volume_bars IN ACCESS EXCLUSIVE MODE;

  SELECT * INTO v_manifest
  FROM private.luna_m1_volume_archive_manifest_v2
  WHERE archive_batch=p_archive_batch
    AND session_date=p_session_date
    AND status='VERIFIED';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'VERIFIED_V2_ARCHIVE_MANIFEST_REQUIRED';
  END IF;

  PERFORM public.luna_validate_m1_volume_archive_payload_v2(
    p_archive_batch,p_session_date,p_rows_ndjson
  );

  v_clean := regexp_replace(p_rows_ndjson,E'\n+$','');
  v_payload := ('[' || replace(v_clean,E'\n',',') || ']')::jsonb;

  CREATE TEMP TABLE luna_m1_volume_restore_stage_v2 ON COMMIT DROP AS
  SELECT (jsonb_populate_record(NULL::public.luna_toptrader_m1_volume_bars,e.value)).*
  FROM jsonb_array_elements(v_payload) e(value);

  SELECT
    count(*)::bigint,
    md5(coalesce(string_agg(to_jsonb(s)::text,E'\n' ORDER BY s.symbol,s.bar_start_utc),''))
  INTO v_rows,v_stage_md5
  FROM pg_temp.luna_m1_volume_restore_stage_v2 s;

  IF v_rows<>v_manifest.row_count
     OR v_stage_md5 IS DISTINCT FROM v_manifest.source_md5
     OR EXISTS (
       SELECT 1 FROM pg_temp.luna_m1_volume_restore_stage_v2 s
       WHERE s.session_date IS DISTINCT FROM p_session_date
          OR s.symbol IS NULL OR s.bar_start_utc IS NULL
     ) THEN
    RAISE EXCEPTION 'RESTORE_STAGE_DOES_NOT_MATCH_VERIFIED_SOURCE_MANIFEST';
  END IF;

  v_target := public.luna_get_m1_volume_archive_source_signature_v2(p_session_date);
  v_target_rows := coalesce((v_target->>'row_count')::bigint,0);
  v_target_md5 := v_target->>'source_md5';

  IF v_target_rows>0 THEN
    IF v_target_rows=v_manifest.row_count
       AND v_target_md5=v_manifest.source_md5 THEN
      RETURN jsonb_build_object(
        'ok',true,'status','ALREADY_RESTORED',
        'session_date',p_session_date,'restored_rows',0,
        'source_md5',v_target_md5
      );
    END IF;
    RAISE EXCEPTION 'RESTORE_REFUSED_TARGET_HAS_DIFFERENT_SOURCE_DATA';
  END IF;

  INSERT INTO public.luna_toptrader_m1_volume_bars(
    symbol,market,bar_start_utc,open,high,low,close,
    tick_volume,real_volume_lots,spread,volume_unit,quality_status,source,fetched_at
  )
  SELECT
    symbol,market,bar_start_utc,open,high,low,close,
    tick_volume,real_volume_lots,spread,volume_unit,quality_status,source,fetched_at
  FROM pg_temp.luna_m1_volume_restore_stage_v2
  ORDER BY symbol,bar_start_utc;

  GET DIAGNOSTICS v_inserted=ROW_COUNT;

  v_after := public.luna_get_m1_volume_archive_source_signature_v2(p_session_date);
  IF (v_after->>'row_count')::bigint<>v_manifest.row_count
     OR v_after->>'source_md5' IS DISTINCT FROM v_manifest.source_md5 THEN
    RAISE EXCEPTION 'RESTORE_POST_INSERT_SIGNATURE_MISMATCH';
  END IF;

  RETURN jsonb_build_object(
    'ok',true,'status','RESTORED_AND_VERIFIED',
    'session_date',p_session_date,'restored_rows',v_inserted,
    'source_md5',v_after->>'source_md5'
  );
END;
$function$;

CREATE OR REPLACE FUNCTION private.luna_prune_m1_volume_bars_after_verified_archive_v2()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog','public','private'
AS $function$
DECLARE
  v_archive_batch constant text:='M1_VOLUME_BARS_STALE_V2_20261202';
  v_source_rows bigint;
  v_source_days integer;
  v_archived_rows bigint;
  v_archived_days integer;
  v_mismatch_count integer;
  v_unverified_objects integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('luna_m1_volume_bars_verified_archive_prune_v2'));

  -- Block ingest/restore writers for the full validation + truncate transaction.
  LOCK TABLE public.luna_toptrader_m1_volume_bars IN ACCESS EXCLUSIVE MODE;

  SELECT count(*),count(DISTINCT session_date)
    INTO v_source_rows,v_source_days
  FROM public.luna_toptrader_m1_volume_bars;

  SELECT coalesce(sum(row_count),0),count(*)::integer
    INTO v_archived_rows,v_archived_days
  FROM private.luna_m1_volume_archive_manifest_v2
  WHERE archive_batch=v_archive_batch AND status='VERIFIED';

  IF v_source_rows=0 THEN
    RETURN jsonb_build_object('ok',true,'status','ALREADY_EMPTY','rows_pruned',0);
  END IF;

  IF v_source_rows<>v_archived_rows OR v_source_days<>v_archived_days THEN
    RAISE EXCEPTION 'ARCHIVE_COMPLETENESS_MISMATCH';
  END IF;

  SELECT count(*)::integer INTO v_unverified_objects
  FROM private.luna_m1_volume_archive_manifest_v2 m
  LEFT JOIN private.luna_m1_volume_archive_object_verifications_v2 v
    ON v.archive_batch=m.archive_batch AND v.session_date=m.session_date
  WHERE m.archive_batch=v_archive_batch
    AND m.status='VERIFIED'
    AND (
      v.session_date IS NULL
      OR v.verified_at < now()-interval '15 minutes'
      OR v.object_path IS DISTINCT FROM m.object_path
      OR v.row_count IS DISTINCT FROM m.row_count
      OR v.raw_bytes IS DISTINCT FROM m.raw_bytes
      OR v.compressed_bytes IS DISTINCT FROM m.compressed_bytes
      OR v.source_md5 IS DISTINCT FROM m.source_md5
      OR v.raw_sha256 IS DISTINCT FROM m.raw_sha256
      OR v.compressed_sha256 IS DISTINCT FROM m.compressed_sha256
    );

  IF v_unverified_objects>0 THEN
    RAISE EXCEPTION 'ARCHIVE_STORAGE_OBJECT_READBACK_RECEIPTS_MISSING_OR_STALE: %',v_unverified_objects;
  END IF;

  SELECT count(*) INTO v_mismatch_count
  FROM (
    SELECT session_date,count(*)::bigint row_count,
      md5(coalesce(string_agg(to_jsonb(b)::text,E'\n' ORDER BY b.symbol,b.bar_start_utc),'')) source_md5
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
    'rows_pruned',v_source_rows,
    'session_days_archived',v_source_days,
    'archive_rows_verified',v_archived_rows,
    'storage_objects_verified',true,
    'table_lock','ACCESS EXCLUSIVE',
    'paper_only',true,'orders_created',false,'live_orders_created',false
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.luna_export_m1_volume_bars_page_v1(date,text,timestamp with time zone,integer)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.luna_export_m1_volume_bars_page_v1(date,text,timestamp with time zone,integer)
  TO service_role;

REVOKE ALL ON FUNCTION public.luna_validate_m1_volume_archive_payload_v2(text,date,text)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.luna_validate_m1_volume_archive_payload_v2(text,date,text)
  TO service_role;

REVOKE ALL ON FUNCTION public.luna_record_m1_volume_archive_object_verification_v2(text,date,text,bigint,bigint,bigint,text,text,text)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.luna_record_m1_volume_archive_object_verification_v2(text,date,text,bigint,bigint,bigint,text,text,text)
  TO service_role;

REVOKE ALL ON FUNCTION public.luna_restore_m1_volume_archive_rows_v2(text,date,text)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.luna_restore_m1_volume_archive_rows_v2(text,date,text)
  TO service_role;
