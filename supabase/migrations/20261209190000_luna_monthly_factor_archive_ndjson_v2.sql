-- Versioned monthly-factor archive with PostgreSQL-native NDJSON serialization.
-- The payload remains raw text across the JS/Storage boundary; numeric values are parsed
-- and typed only inside PostgreSQL, then checked against the source signature.

CREATE TABLE IF NOT EXISTS private.luna_monthly_factor_archive_manifest_v2 (
  dataset_id uuid NOT NULL,
  month_end date NOT NULL,
  bucket_id text NOT NULL,
  object_path text NOT NULL,
  factor_row_count bigint NOT NULL CHECK (factor_row_count >= 0),
  rank_row_count bigint NOT NULL CHECK (rank_row_count >= 0),
  raw_bytes bigint NOT NULL CHECK (raw_bytes > 0),
  compressed_bytes bigint NOT NULL CHECK (compressed_bytes > 0),
  factor_source_md5 text NOT NULL CHECK (factor_source_md5 ~ '^[0-9a-f]{32}$'),
  rank_source_md5 text NOT NULL CHECK (rank_source_md5 ~ '^[0-9a-f]{32}$'),
  raw_sha256 text NOT NULL CHECK (raw_sha256 ~ '^[0-9a-f]{64}$'),
  compressed_sha256 text NOT NULL CHECK (compressed_sha256 ~ '^[0-9a-f]{64}$'),
  payload_format text NOT NULL DEFAULT 'POSTGRES_ROW_NDJSON_V2'
    CHECK (payload_format = 'POSTGRES_ROW_NDJSON_V2'),
  status text NOT NULL CHECK (status IN ('VERIFIED')),
  verified_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (dataset_id, month_end),
  UNIQUE (bucket_id, object_path)
);

ALTER TABLE private.luna_monthly_factor_archive_manifest_v2 ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE private.luna_monthly_factor_archive_manifest_v2 FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE private.luna_monthly_factor_archive_manifest_v2 TO service_role;
GRANT USAGE ON SCHEMA public, private TO service_role;

CREATE OR REPLACE FUNCTION public.luna_export_monthly_factor_archive_ndjson_page_v2(
  p_dataset_id uuid,
  p_month_end date,
  p_table_kind text,
  p_after_symbol text DEFAULT NULL,
  p_after_rank_version text DEFAULT NULL,
  p_limit integer DEFAULT 500
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'private', 'pg_temp'
AS $function$
DECLARE
  v_limit integer := greatest(1, least(coalesce(p_limit, 500), 500));
  v_rows_ndjson text := '';
  v_count integer := 0;
  v_next_symbol text;
  v_next_rank_version text;
BEGIN
  IF p_dataset_id IS NULL OR p_month_end IS NULL THEN
    RAISE EXCEPTION 'DATASET_AND_MONTH_REQUIRED';
  END IF;
  IF p_month_end >= date '2026-06-01' THEN
    RAISE EXCEPTION 'MONTH_WITHIN_ONLINE_RETENTION_WINDOW';
  END IF;
  IF p_table_kind NOT IN ('FACTORS', 'RANKS') THEN
    RAISE EXCEPTION 'TABLE_KIND_MUST_BE_FACTORS_OR_RANKS';
  END IF;
  IF (p_after_symbol IS NULL) <> (p_after_rank_version IS NULL)
     AND p_table_kind = 'RANKS' THEN
    RAISE EXCEPTION 'RANK_CURSOR_MUST_HAVE_SYMBOL_AND_VERSION';
  END IF;

  IF p_table_kind = 'FACTORS' THEN
    WITH page AS MATERIALIZED (
      SELECT *
      FROM private.luna_research_monthly_price_factors_v2
      WHERE dataset_id = p_dataset_id
        AND month_end = p_month_end
        AND (p_after_symbol IS NULL OR symbol > p_after_symbol)
      ORDER BY symbol
      LIMIT v_limit
    )
    SELECT
      coalesce(
        string_agg(
          jsonb_build_object('table_kind', 'FACTORS', 'row', to_jsonb(page))::text,
          E'\n' ORDER BY page.symbol
        ),
        ''
      ),
      count(*)::integer,
      (array_agg(page.symbol ORDER BY page.symbol DESC))[1],
      NULL::text
    INTO v_rows_ndjson, v_count, v_next_symbol, v_next_rank_version
    FROM page;
  ELSE
    WITH page AS MATERIALIZED (
      SELECT *
      FROM private.luna_research_factor_ranks_v2
      WHERE dataset_id = p_dataset_id
        AND month_end = p_month_end
        AND (
          p_after_symbol IS NULL
          OR (symbol, rank_version) > (p_after_symbol, coalesce(p_after_rank_version, ''))
        )
      ORDER BY symbol, rank_version
      LIMIT v_limit
    )
    SELECT
      coalesce(
        string_agg(
          jsonb_build_object('table_kind', 'RANKS', 'row', to_jsonb(page))::text,
          E'\n' ORDER BY page.symbol, page.rank_version
        ),
        ''
      ),
      count(*)::integer,
      (array_agg(page.symbol ORDER BY page.symbol DESC, page.rank_version DESC))[1],
      (array_agg(page.rank_version ORDER BY page.symbol DESC, page.rank_version DESC))[1]
    INTO v_rows_ndjson, v_count, v_next_symbol, v_next_rank_version
    FROM page;
  END IF;

  RETURN jsonb_build_object(
    'rows_ndjson', v_rows_ndjson,
    'row_count', v_count,
    'next_symbol', v_next_symbol,
    'next_rank_version', v_next_rank_version,
    'done', v_count < v_limit
  );
END;
$function$;

CREATE OR REPLACE FUNCTION private.luna_validate_monthly_factor_archive_ndjson_v2(
  p_dataset_id uuid,
  p_month_end date,
  p_rows_ndjson text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'private', 'pg_temp'
AS $function$
DECLARE
  v_total_rows bigint;
  v_invalid_rows bigint;
  v_factor_rows bigint;
  v_factor_distinct bigint;
  v_factor_invalid bigint;
  v_factor_md5 text;
  v_rank_rows bigint;
  v_rank_distinct bigint;
  v_rank_invalid bigint;
  v_rank_md5 text;
  v_expected jsonb;
  v_expected_factor_rows bigint;
  v_expected_rank_rows bigint;
  v_expected_factor_md5 text;
  v_expected_rank_md5 text;
  v_existing private.luna_monthly_factor_archive_manifest_v2%ROWTYPE;
BEGIN
  IF p_dataset_id IS NULL OR p_month_end IS NULL OR nullif(p_rows_ndjson, '') IS NULL THEN
    RAISE EXCEPTION 'ARCHIVE_PAYLOAD_REQUIRED_FIELDS_MISSING';
  END IF;
  IF p_month_end >= date '2026-06-01' THEN
    RAISE EXCEPTION 'MONTH_WITHIN_ONLINE_RETENTION_WINDOW';
  END IF;
  IF octet_length(p_rows_ndjson) > 32 * 1024 * 1024 THEN
    RAISE EXCEPTION 'ARCHIVE_PAYLOAD_EXCEEDS_32MB_RPC_LIMIT';
  END IF;

  WITH lines AS MATERIALIZED (
    SELECT line::jsonb AS item, ord
    FROM regexp_split_to_table(p_rows_ndjson, E'\n') WITH ORDINALITY AS x(line, ord)
    WHERE btrim(line) <> ''
  )
  SELECT count(*)::bigint,
         count(*) FILTER (
           WHERE jsonb_typeof(item) IS DISTINCT FROM 'object'
              OR (
                item->>'table_kind' IS DISTINCT FROM 'FACTORS'
                AND item->>'table_kind' IS DISTINCT FROM 'RANKS'
              )
              OR jsonb_typeof(item->'row') IS DISTINCT FROM 'object'
              OR item->'row'->>'dataset_id' IS DISTINCT FROM p_dataset_id::text
              OR item->'row'->>'month_end' IS DISTINCT FROM p_month_end::text
         )::bigint
    INTO v_total_rows, v_invalid_rows
  FROM lines;

  IF v_total_rows = 0 THEN
    RAISE EXCEPTION 'ARCHIVE_PAYLOAD_EMPTY';
  END IF;
  IF v_invalid_rows > 0 THEN
    RAISE EXCEPTION 'ARCHIVE_PAYLOAD_INVALID_WRAPPER_OR_SCOPE: % rows', v_invalid_rows;
  END IF;

  WITH lines AS MATERIALIZED (
    SELECT line::jsonb AS item, ord
    FROM regexp_split_to_table(p_rows_ndjson, E'\n') WITH ORDINALITY AS x(line, ord)
    WHERE btrim(line) <> ''
      AND line::jsonb->>'table_kind' = 'FACTORS'
  ),
  typed_rows AS MATERIALIZED (
    SELECT (jsonb_populate_record(
      NULL::private.luna_research_monthly_price_factors_v2,
      item->'row'
    )).*
    FROM lines
  )
  SELECT
    count(*)::bigint,
    count(DISTINCT symbol)::bigint,
    count(*) FILTER (
      WHERE dataset_id IS DISTINCT FROM p_dataset_id
         OR month_end IS DISTINCT FROM p_month_end
         OR symbol IS NULL
         OR observation_date IS NULL
         OR feature_version IS NULL
         OR is_pit_verified IS NULL
         OR updated_at IS NULL
    )::bigint,
    md5(coalesce(string_agg(to_jsonb(typed_rows)::text, E'\n' ORDER BY symbol), ''))
  INTO v_factor_rows, v_factor_distinct, v_factor_invalid, v_factor_md5
  FROM typed_rows;

  WITH lines AS MATERIALIZED (
    SELECT line::jsonb AS item, ord
    FROM regexp_split_to_table(p_rows_ndjson, E'\n') WITH ORDINALITY AS x(line, ord)
    WHERE btrim(line) <> ''
      AND line::jsonb->>'table_kind' = 'RANKS'
  ),
  typed_rows AS MATERIALIZED (
    SELECT (jsonb_populate_record(
      NULL::private.luna_research_factor_ranks_v2,
      item->'row'
    )).*
    FROM lines
  )
  SELECT
    count(*)::bigint,
    count(DISTINCT (symbol, rank_version))::bigint,
    count(*) FILTER (
      WHERE dataset_id IS DISTINCT FROM p_dataset_id
         OR month_end IS DISTINCT FROM p_month_end
         OR symbol IS NULL
         OR observation_date IS NULL
         OR adj_close IS NULL
         OR rank_version IS NULL
         OR source_feature_version IS NULL
         OR created_at IS NULL
    )::bigint,
    md5(coalesce(string_agg(to_jsonb(typed_rows)::text, E'\n' ORDER BY symbol, rank_version), ''))
  INTO v_rank_rows, v_rank_distinct, v_rank_invalid, v_rank_md5
  FROM typed_rows;

  IF v_factor_rows = 0 OR v_rank_rows = 0 THEN
    RAISE EXCEPTION 'ARCHIVE_PAYLOAD_MUST_CONTAIN_FACTORS_AND_RANKS';
  END IF;
  IF v_factor_rows + v_rank_rows <> v_total_rows THEN
    RAISE EXCEPTION 'ARCHIVE_PAYLOAD_CONTAINS_UNCLASSIFIED_ROWS';
  END IF;
  IF v_factor_rows <> v_factor_distinct OR v_rank_rows <> v_rank_distinct THEN
    RAISE EXCEPTION 'ARCHIVE_PAYLOAD_DUPLICATE_PRIMARY_KEY';
  END IF;
  IF coalesce(v_factor_invalid, 0) > 0 OR coalesce(v_rank_invalid, 0) > 0 THEN
    RAISE EXCEPTION 'ARCHIVE_PAYLOAD_TYPED_ROW_SCOPE_INVALID';
  END IF;

  SELECT * INTO v_existing
  FROM private.luna_monthly_factor_archive_manifest_v2
  WHERE dataset_id = p_dataset_id
    AND month_end = p_month_end;

  IF FOUND AND v_existing.status = 'VERIFIED' THEN
    v_expected_factor_rows := v_existing.factor_row_count;
    v_expected_rank_rows := v_existing.rank_row_count;
    v_expected_factor_md5 := v_existing.factor_source_md5;
    v_expected_rank_md5 := v_existing.rank_source_md5;
  ELSE
    v_expected := public.luna_get_monthly_factor_archive_signature_v1(p_dataset_id, p_month_end);
    v_expected_factor_rows := coalesce((v_expected->>'factor_row_count')::bigint, 0);
    v_expected_rank_rows := coalesce((v_expected->>'rank_row_count')::bigint, 0);
    v_expected_factor_md5 := v_expected->>'factor_source_md5';
    v_expected_rank_md5 := v_expected->>'rank_source_md5';
  END IF;

  IF v_factor_rows <> v_expected_factor_rows
     OR v_rank_rows <> v_expected_rank_rows
     OR v_factor_md5 IS DISTINCT FROM v_expected_factor_md5
     OR v_rank_md5 IS DISTINCT FROM v_expected_rank_md5 THEN
    RAISE EXCEPTION
      'ARCHIVE_PAYLOAD_SOURCE_SIGNATURE_MISMATCH: factors %/%, ranks %/%',
      v_factor_rows, v_expected_factor_rows, v_rank_rows, v_expected_rank_rows;
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'status', 'POSTGRES_PAYLOAD_SIGNATURE_VERIFIED',
    'dataset_id', p_dataset_id,
    'month_end', p_month_end,
    'factor_row_count', v_factor_rows,
    'rank_row_count', v_rank_rows,
    'factor_source_md5', v_factor_md5,
    'rank_source_md5', v_rank_md5,
    'payload_row_count', v_total_rows
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.luna_get_monthly_factor_archive_manifest_v2(
  p_dataset_id uuid,
  p_month_end date
)
RETURNS jsonb
LANGUAGE sql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'private'
AS $function$
  SELECT coalesce(to_jsonb(m), '{}'::jsonb)
  FROM private.luna_monthly_factor_archive_manifest_v2 m
  WHERE m.dataset_id = p_dataset_id
    AND m.month_end = p_month_end;
$function$;

CREATE OR REPLACE FUNCTION public.luna_record_monthly_factor_archive_manifest_v2(
  p_dataset_id uuid,
  p_month_end date,
  p_bucket_id text,
  p_object_path text,
  p_rows_ndjson text,
  p_raw_bytes bigint,
  p_compressed_bytes bigint,
  p_raw_sha256 text,
  p_compressed_sha256 text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'private'
AS $function$
DECLARE
  v_validation jsonb;
  v_existing private.luna_monthly_factor_archive_manifest_v2%ROWTYPE;
  v_factor_rows bigint;
  v_rank_rows bigint;
  v_factor_md5 text;
  v_rank_md5 text;
BEGIN
  IF p_dataset_id IS NULL OR p_bucket_id IS NULL OR p_object_path IS NULL THEN
    RAISE EXCEPTION 'ARCHIVE_MANIFEST_REQUIRED_FIELDS_MISSING';
  END IF;
  IF p_bucket_id <> 'luna-derived-archive'
     OR p_object_path <> 'luna-monthly-research-factors-v3/' || p_dataset_id::text || '/' || p_month_end::text || '.ndjson.gz' THEN
    RAISE EXCEPTION 'ARCHIVE_OBJECT_PATH_OUTSIDE_V3_NAMESPACE';
  END IF;
  IF p_month_end IS NULL OR p_rows_ndjson IS NULL THEN
    RAISE EXCEPTION 'ARCHIVE_MANIFEST_REQUIRED_FIELDS_MISSING';
  END IF;
  IF octet_length(p_rows_ndjson) > 32 * 1024 * 1024
     OR p_raw_bytes <> octet_length(p_rows_ndjson)
     OR p_compressed_bytes <= 0
     OR p_raw_sha256 !~ '^[0-9a-f]{64}$'
     OR p_compressed_sha256 !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'ARCHIVE_MANIFEST_INVALID_FILE_METRICS';
  END IF;

  v_validation := private.luna_validate_monthly_factor_archive_ndjson_v2(
    p_dataset_id, p_month_end, p_rows_ndjson
  );
  v_factor_rows := (v_validation->>'factor_row_count')::bigint;
  v_rank_rows := (v_validation->>'rank_row_count')::bigint;
  v_factor_md5 := v_validation->>'factor_source_md5';
  v_rank_md5 := v_validation->>'rank_source_md5';

  SELECT * INTO v_existing
  FROM private.luna_monthly_factor_archive_manifest_v2
  WHERE dataset_id = p_dataset_id
    AND month_end = p_month_end;

  IF FOUND AND (
    v_existing.factor_row_count IS DISTINCT FROM v_factor_rows
    OR v_existing.rank_row_count IS DISTINCT FROM v_rank_rows
    OR v_existing.factor_source_md5 IS DISTINCT FROM v_factor_md5
    OR v_existing.rank_source_md5 IS DISTINCT FROM v_rank_md5
    OR v_existing.bucket_id IS DISTINCT FROM p_bucket_id
    OR v_existing.raw_bytes IS DISTINCT FROM p_raw_bytes
    OR v_existing.compressed_bytes IS DISTINCT FROM p_compressed_bytes
    OR v_existing.raw_sha256 IS DISTINCT FROM p_raw_sha256
    OR v_existing.compressed_sha256 IS DISTINCT FROM p_compressed_sha256
    OR v_existing.object_path IS DISTINCT FROM p_object_path
  ) THEN
    RAISE EXCEPTION 'MONTHLY_FACTOR_ARCHIVE_V2_MANIFEST_CONFLICT';
  END IF;

  INSERT INTO private.luna_monthly_factor_archive_manifest_v2 (
    dataset_id, month_end, bucket_id, object_path,
    factor_row_count, rank_row_count, raw_bytes, compressed_bytes,
    factor_source_md5, rank_source_md5, raw_sha256, compressed_sha256,
    payload_format, status, verified_at
  )
  VALUES (
    p_dataset_id, p_month_end, p_bucket_id, p_object_path,
    v_factor_rows, v_rank_rows, p_raw_bytes, p_compressed_bytes,
    v_factor_md5, v_rank_md5, p_raw_sha256, p_compressed_sha256,
    'POSTGRES_ROW_NDJSON_V2', 'VERIFIED', now()
  )
  ON CONFLICT (dataset_id, month_end) DO UPDATE SET
    verified_at = excluded.verified_at,
    status = excluded.status;

  RETURN jsonb_build_object(
    'ok', true,
    'status', 'VERIFIED_POSTGRES_NDJSON_V2',
    'dataset_id', p_dataset_id,
    'month_end', p_month_end,
    'factor_row_count', v_factor_rows,
    'rank_row_count', v_rank_rows,
    'factor_source_md5', v_factor_md5,
    'rank_source_md5', v_rank_md5,
    'raw_sha256', p_raw_sha256,
    'compressed_sha256', p_compressed_sha256,
    'validation', v_validation
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.luna_restore_monthly_factor_archive_ndjson_v2(
  p_dataset_id uuid,
  p_month_end date,
  p_rows_ndjson text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'private', 'pg_temp'
AS $function$
DECLARE
  v_manifest private.luna_monthly_factor_archive_manifest_v2%ROWTYPE;
  v_validation jsonb;
  v_current jsonb;
  v_factor_inserted bigint := 0;
  v_rank_inserted bigint := 0;
  v_after jsonb;
BEGIN
  SELECT * INTO v_manifest
  FROM private.luna_monthly_factor_archive_manifest_v2
  WHERE dataset_id = p_dataset_id
    AND month_end = p_month_end
    AND status = 'VERIFIED';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'VERIFIED_V2_MONTHLY_FACTOR_ARCHIVE_REQUIRED';
  END IF;

  LOCK TABLE private.luna_research_monthly_price_factors_v2 IN SHARE ROW EXCLUSIVE MODE;
  LOCK TABLE private.luna_research_factor_ranks_v2 IN SHARE ROW EXCLUSIVE MODE;

  v_validation := private.luna_validate_monthly_factor_archive_ndjson_v2(
    p_dataset_id, p_month_end, p_rows_ndjson
  );

  v_current := public.luna_get_monthly_factor_archive_signature_v1(p_dataset_id, p_month_end);
  IF (v_current->>'factor_row_count')::bigint > 0
     OR (v_current->>'rank_row_count')::bigint > 0 THEN
    IF (v_current->>'factor_row_count')::bigint = v_manifest.factor_row_count
       AND (v_current->>'rank_row_count')::bigint = v_manifest.rank_row_count
       AND v_current->>'factor_source_md5' = v_manifest.factor_source_md5
       AND v_current->>'rank_source_md5' = v_manifest.rank_source_md5 THEN
      RETURN jsonb_build_object(
        'ok', true, 'status', 'ALREADY_RESTORED_EXACTLY',
        'dataset_id', p_dataset_id, 'month_end', p_month_end
      );
    END IF;
    RAISE EXCEPTION 'RESTORE_REFUSED_NONEMPTY_TARGET_WITH_DIFFERENT_SIGNATURE';
  END IF;

  WITH lines AS MATERIALIZED (
    SELECT line::jsonb AS item, ord
    FROM regexp_split_to_table(p_rows_ndjson, E'\n') WITH ORDINALITY AS x(line, ord)
    WHERE btrim(line) <> ''
      AND line::jsonb->>'table_kind' = 'FACTORS'
  ),
  payload AS (
    SELECT coalesce(jsonb_agg(item->'row' ORDER BY ord), '[]'::jsonb) AS rows
    FROM lines
  )
  INSERT INTO private.luna_research_monthly_price_factors_v2
  SELECT *
  FROM jsonb_populate_recordset(
    NULL::private.luna_research_monthly_price_factors_v2,
    (SELECT rows FROM payload)
  );

  GET DIAGNOSTICS v_factor_inserted = ROW_COUNT;

  WITH lines AS MATERIALIZED (
    SELECT line::jsonb AS item, ord
    FROM regexp_split_to_table(p_rows_ndjson, E'\n') WITH ORDINALITY AS x(line, ord)
    WHERE btrim(line) <> ''
      AND line::jsonb->>'table_kind' = 'RANKS'
  ),
  payload AS (
    SELECT coalesce(jsonb_agg(item->'row' ORDER BY ord), '[]'::jsonb) AS rows
    FROM lines
  )
  INSERT INTO private.luna_research_factor_ranks_v2
  SELECT *
  FROM jsonb_populate_recordset(
    NULL::private.luna_research_factor_ranks_v2,
    (SELECT rows FROM payload)
  );

  GET DIAGNOSTICS v_rank_inserted = ROW_COUNT;

  v_after := public.luna_get_monthly_factor_archive_signature_v1(p_dataset_id, p_month_end);
  IF (v_after->>'factor_row_count')::bigint <> v_manifest.factor_row_count
     OR (v_after->>'rank_row_count')::bigint <> v_manifest.rank_row_count
     OR v_after->>'factor_source_md5' IS DISTINCT FROM v_manifest.factor_source_md5
     OR v_after->>'rank_source_md5' IS DISTINCT FROM v_manifest.rank_source_md5 THEN
    RAISE EXCEPTION 'RESTORE_POST_INSERT_SOURCE_SIGNATURE_MISMATCH';
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'status', 'RESTORED_AND_POSTCHECK_VERIFIED',
    'dataset_id', p_dataset_id,
    'month_end', p_month_end,
    'factor_rows_restored', v_factor_inserted,
    'rank_rows_restored', v_rank_inserted,
    'source_signature', v_after,
    'rank_precision_rebuild', false
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.luna_list_monthly_factor_archive_months_v2(
  p_dataset_id uuid,
  p_before date DEFAULT date '2026-06-01'
)
RETURNS jsonb
LANGUAGE sql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'private'
AS $function$
  SELECT coalesce(jsonb_agg(to_jsonb(m) ORDER BY m.month_end), '[]'::jsonb)
  FROM private.luna_monthly_factor_archive_manifest_v2 m
  WHERE m.dataset_id = p_dataset_id
    AND m.month_end < p_before
    AND m.status = 'VERIFIED';
$function$;

REVOKE ALL ON FUNCTION private.luna_validate_monthly_factor_archive_ndjson_v2(uuid,date,text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.luna_validate_monthly_factor_archive_ndjson_v2(uuid,date,text)
  TO service_role;

REVOKE ALL ON FUNCTION public.luna_export_monthly_factor_archive_ndjson_page_v2(uuid,date,text,text,text,integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.luna_export_monthly_factor_archive_ndjson_page_v2(uuid,date,text,text,text,integer)
  TO service_role;

REVOKE ALL ON FUNCTION public.luna_get_monthly_factor_archive_manifest_v2(uuid,date)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.luna_get_monthly_factor_archive_manifest_v2(uuid,date)
  TO service_role;

REVOKE ALL ON FUNCTION public.luna_record_monthly_factor_archive_manifest_v2(uuid,date,text,text,text,bigint,bigint,text,text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.luna_record_monthly_factor_archive_manifest_v2(uuid,date,text,text,text,bigint,bigint,text,text)
  TO service_role;

REVOKE ALL ON FUNCTION public.luna_restore_monthly_factor_archive_ndjson_v2(uuid,date,text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.luna_restore_monthly_factor_archive_ndjson_v2(uuid,date,text)
  TO service_role;

REVOKE ALL ON FUNCTION public.luna_list_monthly_factor_archive_months_v2(uuid,date)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.luna_list_monthly_factor_archive_months_v2(uuid,date)
  TO service_role;

     OR p_compressed_sha256 !~ '^[0-9a-f]{64}

  v_validation := private.luna_validate_monthly_factor_archive_ndjson_v2(
    p_dataset_id, p_month_end, p_rows_ndjson
  );
  v_factor_rows := (v_validation->>'factor_row_count')::bigint;
  v_rank_rows := (v_validation->>'rank_row_count')::bigint;
  v_factor_md5 := v_validation->>'factor_source_md5';
  v_rank_md5 := v_validation->>'rank_source_md5';

  SELECT * INTO v_existing
  FROM private.luna_monthly_factor_archive_manifest_v2
  WHERE dataset_id = p_dataset_id
    AND month_end = p_month_end;

  IF FOUND AND (
    v_existing.factor_row_count IS DISTINCT FROM v_factor_rows
    OR v_existing.rank_row_count IS DISTINCT FROM v_rank_rows
    OR v_existing.factor_source_md5 IS DISTINCT FROM v_factor_md5
    OR v_existing.rank_source_md5 IS DISTINCT FROM v_rank_md5
    OR v_existing.raw_sha256 IS DISTINCT FROM p_raw_sha256
    OR v_existing.compressed_sha256 IS DISTINCT FROM p_compressed_sha256
    OR v_existing.object_path IS DISTINCT FROM p_object_path
  ) THEN
    RAISE EXCEPTION 'MONTHLY_FACTOR_ARCHIVE_V2_MANIFEST_CONFLICT';
  END IF;

  INSERT INTO private.luna_monthly_factor_archive_manifest_v2 (
    dataset_id, month_end, bucket_id, object_path,
    factor_row_count, rank_row_count, raw_bytes, compressed_bytes,
    factor_source_md5, rank_source_md5, raw_sha256, compressed_sha256,
    payload_format, status, verified_at
  )
  VALUES (
    p_dataset_id, p_month_end, p_bucket_id, p_object_path,
    v_factor_rows, v_rank_rows, p_raw_bytes, p_compressed_bytes,
    v_factor_md5, v_rank_md5, p_raw_sha256, p_compressed_sha256,
    'POSTGRES_ROW_NDJSON_V2', 'VERIFIED', now()
  )
  ON CONFLICT (dataset_id, month_end) DO UPDATE SET
    verified_at = excluded.verified_at,
    status = excluded.status;

  RETURN jsonb_build_object(
    'ok', true,
    'status', 'VERIFIED_POSTGRES_NDJSON_V2',
    'dataset_id', p_dataset_id,
    'month_end', p_month_end,
    'factor_row_count', v_factor_rows,
    'rank_row_count', v_rank_rows,
    'factor_source_md5', v_factor_md5,
    'rank_source_md5', v_rank_md5,
    'raw_sha256', p_raw_sha256,
    'compressed_sha256', p_compressed_sha256,
    'validation', v_validation
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.luna_restore_monthly_factor_archive_ndjson_v2(
  p_dataset_id uuid,
  p_month_end date,
  p_rows_ndjson text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'private', 'pg_temp'
AS $function$
DECLARE
  v_manifest private.luna_monthly_factor_archive_manifest_v2%ROWTYPE;
  v_validation jsonb;
  v_current jsonb;
  v_factor_inserted bigint := 0;
  v_rank_inserted bigint := 0;
  v_after jsonb;
BEGIN
  SELECT * INTO v_manifest
  FROM private.luna_monthly_factor_archive_manifest_v2
  WHERE dataset_id = p_dataset_id
    AND month_end = p_month_end
    AND status = 'VERIFIED';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'VERIFIED_V2_MONTHLY_FACTOR_ARCHIVE_REQUIRED';
  END IF;

  LOCK TABLE private.luna_research_monthly_price_factors_v2 IN SHARE ROW EXCLUSIVE MODE;
  LOCK TABLE private.luna_research_factor_ranks_v2 IN SHARE ROW EXCLUSIVE MODE;

  v_validation := private.luna_validate_monthly_factor_archive_ndjson_v2(
    p_dataset_id, p_month_end, p_rows_ndjson
  );

  v_current := public.luna_get_monthly_factor_archive_signature_v1(p_dataset_id, p_month_end);
  IF (v_current->>'factor_row_count')::bigint > 0
     OR (v_current->>'rank_row_count')::bigint > 0 THEN
    IF (v_current->>'factor_row_count')::bigint = v_manifest.factor_row_count
       AND (v_current->>'rank_row_count')::bigint = v_manifest.rank_row_count
       AND v_current->>'factor_source_md5' = v_manifest.factor_source_md5
       AND v_current->>'rank_source_md5' = v_manifest.rank_source_md5 THEN
      RETURN jsonb_build_object(
        'ok', true, 'status', 'ALREADY_RESTORED_EXACTLY',
        'dataset_id', p_dataset_id, 'month_end', p_month_end
      );
    END IF;
    RAISE EXCEPTION 'RESTORE_REFUSED_NONEMPTY_TARGET_WITH_DIFFERENT_SIGNATURE';
  END IF;

  WITH lines AS MATERIALIZED (
    SELECT line::jsonb AS item, ord
    FROM regexp_split_to_table(p_rows_ndjson, E'\n') WITH ORDINALITY AS x(line, ord)
    WHERE btrim(line) <> ''
      AND line::jsonb->>'table_kind' = 'FACTORS'
  ),
  payload AS (
    SELECT coalesce(jsonb_agg(item->'row' ORDER BY ord), '[]'::jsonb) AS rows
    FROM lines
  )
  INSERT INTO private.luna_research_monthly_price_factors_v2
  SELECT *
  FROM jsonb_populate_recordset(
    NULL::private.luna_research_monthly_price_factors_v2,
    (SELECT rows FROM payload)
  );

  GET DIAGNOSTICS v_factor_inserted = ROW_COUNT;

  WITH lines AS MATERIALIZED (
    SELECT line::jsonb AS item, ord
    FROM regexp_split_to_table(p_rows_ndjson, E'\n') WITH ORDINALITY AS x(line, ord)
    WHERE btrim(line) <> ''
      AND line::jsonb->>'table_kind' = 'RANKS'
  ),
  payload AS (
    SELECT coalesce(jsonb_agg(item->'row' ORDER BY ord), '[]'::jsonb) AS rows
    FROM lines
  )
  INSERT INTO private.luna_research_factor_ranks_v2
  SELECT *
  FROM jsonb_populate_recordset(
    NULL::private.luna_research_factor_ranks_v2,
    (SELECT rows FROM payload)
  );

  GET DIAGNOSTICS v_rank_inserted = ROW_COUNT;

  v_after := public.luna_get_monthly_factor_archive_signature_v1(p_dataset_id, p_month_end);
  IF (v_after->>'factor_row_count')::bigint <> v_manifest.factor_row_count
     OR (v_after->>'rank_row_count')::bigint <> v_manifest.rank_row_count
     OR v_after->>'factor_source_md5' IS DISTINCT FROM v_manifest.factor_source_md5
     OR v_after->>'rank_source_md5' IS DISTINCT FROM v_manifest.rank_source_md5 THEN
    RAISE EXCEPTION 'RESTORE_POST_INSERT_SOURCE_SIGNATURE_MISMATCH';
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'status', 'RESTORED_AND_POSTCHECK_VERIFIED',
    'dataset_id', p_dataset_id,
    'month_end', p_month_end,
    'factor_rows_restored', v_factor_inserted,
    'rank_rows_restored', v_rank_inserted,
    'source_signature', v_after,
    'rank_precision_rebuild', false
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.luna_list_monthly_factor_archive_months_v2(
  p_dataset_id uuid,
  p_before date DEFAULT date '2026-06-01'
)
RETURNS jsonb
LANGUAGE sql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'private'
AS $function$
  SELECT coalesce(jsonb_agg(to_jsonb(m) ORDER BY m.month_end), '[]'::jsonb)
  FROM private.luna_monthly_factor_archive_manifest_v2 m
  WHERE m.dataset_id = p_dataset_id
    AND m.month_end < p_before
    AND m.status = 'VERIFIED';
$function$;

REVOKE ALL ON FUNCTION public.luna_export_monthly_factor_archive_ndjson_page_v2(uuid,date,text,text,text,integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.luna_export_monthly_factor_archive_ndjson_page_v2(uuid,date,text,text,text,integer)
  TO service_role;

REVOKE ALL ON FUNCTION public.luna_get_monthly_factor_archive_manifest_v2(uuid,date)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.luna_get_monthly_factor_archive_manifest_v2(uuid,date)
  TO service_role;

REVOKE ALL ON FUNCTION public.luna_record_monthly_factor_archive_manifest_v2(uuid,date,text,text,text,bigint,bigint,text,text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.luna_record_monthly_factor_archive_manifest_v2(uuid,date,text,text,text,bigint,bigint,text,text)
  TO service_role;

REVOKE ALL ON FUNCTION public.luna_restore_monthly_factor_archive_ndjson_v2(uuid,date,text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.luna_restore_monthly_factor_archive_ndjson_v2(uuid,date,text)
  TO service_role;

REVOKE ALL ON FUNCTION public.luna_list_monthly_factor_archive_months_v2(uuid,date)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.luna_list_monthly_factor_archive_months_v2(uuid,date)
  TO service_role;
 THEN
    RAISE EXCEPTION 'ARCHIVE_MANIFEST_INVALID_FILE_METRICS';
  END IF;

  v_validation := private.luna_validate_monthly_factor_archive_ndjson_v2(
    p_dataset_id, p_month_end, p_rows_ndjson
  );
  v_factor_rows := (v_validation->>'factor_row_count')::bigint;
  v_rank_rows := (v_validation->>'rank_row_count')::bigint;
  v_factor_md5 := v_validation->>'factor_source_md5';
  v_rank_md5 := v_validation->>'rank_source_md5';

  SELECT * INTO v_existing
  FROM private.luna_monthly_factor_archive_manifest_v2
  WHERE dataset_id = p_dataset_id
    AND month_end = p_month_end;

  IF FOUND AND (
    v_existing.factor_row_count IS DISTINCT FROM v_factor_rows
    OR v_existing.rank_row_count IS DISTINCT FROM v_rank_rows
    OR v_existing.factor_source_md5 IS DISTINCT FROM v_factor_md5
    OR v_existing.rank_source_md5 IS DISTINCT FROM v_rank_md5
    OR v_existing.raw_sha256 IS DISTINCT FROM p_raw_sha256
    OR v_existing.compressed_sha256 IS DISTINCT FROM p_compressed_sha256
    OR v_existing.object_path IS DISTINCT FROM p_object_path
  ) THEN
    RAISE EXCEPTION 'MONTHLY_FACTOR_ARCHIVE_V2_MANIFEST_CONFLICT';
  END IF;

  INSERT INTO private.luna_monthly_factor_archive_manifest_v2 (
    dataset_id, month_end, bucket_id, object_path,
    factor_row_count, rank_row_count, raw_bytes, compressed_bytes,
    factor_source_md5, rank_source_md5, raw_sha256, compressed_sha256,
    payload_format, status, verified_at
  )
  VALUES (
    p_dataset_id, p_month_end, p_bucket_id, p_object_path,
    v_factor_rows, v_rank_rows, p_raw_bytes, p_compressed_bytes,
    v_factor_md5, v_rank_md5, p_raw_sha256, p_compressed_sha256,
    'POSTGRES_ROW_NDJSON_V2', 'VERIFIED', now()
  )
  ON CONFLICT (dataset_id, month_end) DO UPDATE SET
    verified_at = excluded.verified_at,
    status = excluded.status;

  RETURN jsonb_build_object(
    'ok', true,
    'status', 'VERIFIED_POSTGRES_NDJSON_V2',
    'dataset_id', p_dataset_id,
    'month_end', p_month_end,
    'factor_row_count', v_factor_rows,
    'rank_row_count', v_rank_rows,
    'factor_source_md5', v_factor_md5,
    'rank_source_md5', v_rank_md5,
    'raw_sha256', p_raw_sha256,
    'compressed_sha256', p_compressed_sha256,
    'validation', v_validation
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.luna_restore_monthly_factor_archive_ndjson_v2(
  p_dataset_id uuid,
  p_month_end date,
  p_rows_ndjson text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'private', 'pg_temp'
AS $function$
DECLARE
  v_manifest private.luna_monthly_factor_archive_manifest_v2%ROWTYPE;
  v_validation jsonb;
  v_current jsonb;
  v_factor_inserted bigint := 0;
  v_rank_inserted bigint := 0;
  v_after jsonb;
BEGIN
  SELECT * INTO v_manifest
  FROM private.luna_monthly_factor_archive_manifest_v2
  WHERE dataset_id = p_dataset_id
    AND month_end = p_month_end
    AND status = 'VERIFIED';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'VERIFIED_V2_MONTHLY_FACTOR_ARCHIVE_REQUIRED';
  END IF;

  LOCK TABLE private.luna_research_monthly_price_factors_v2 IN SHARE ROW EXCLUSIVE MODE;
  LOCK TABLE private.luna_research_factor_ranks_v2 IN SHARE ROW EXCLUSIVE MODE;

  v_validation := private.luna_validate_monthly_factor_archive_ndjson_v2(
    p_dataset_id, p_month_end, p_rows_ndjson
  );

  v_current := public.luna_get_monthly_factor_archive_signature_v1(p_dataset_id, p_month_end);
  IF (v_current->>'factor_row_count')::bigint > 0
     OR (v_current->>'rank_row_count')::bigint > 0 THEN
    IF (v_current->>'factor_row_count')::bigint = v_manifest.factor_row_count
       AND (v_current->>'rank_row_count')::bigint = v_manifest.rank_row_count
       AND v_current->>'factor_source_md5' = v_manifest.factor_source_md5
       AND v_current->>'rank_source_md5' = v_manifest.rank_source_md5 THEN
      RETURN jsonb_build_object(
        'ok', true, 'status', 'ALREADY_RESTORED_EXACTLY',
        'dataset_id', p_dataset_id, 'month_end', p_month_end
      );
    END IF;
    RAISE EXCEPTION 'RESTORE_REFUSED_NONEMPTY_TARGET_WITH_DIFFERENT_SIGNATURE';
  END IF;

  WITH lines AS MATERIALIZED (
    SELECT line::jsonb AS item, ord
    FROM regexp_split_to_table(p_rows_ndjson, E'\n') WITH ORDINALITY AS x(line, ord)
    WHERE btrim(line) <> ''
      AND line::jsonb->>'table_kind' = 'FACTORS'
  ),
  payload AS (
    SELECT coalesce(jsonb_agg(item->'row' ORDER BY ord), '[]'::jsonb) AS rows
    FROM lines
  )
  INSERT INTO private.luna_research_monthly_price_factors_v2
  SELECT *
  FROM jsonb_populate_recordset(
    NULL::private.luna_research_monthly_price_factors_v2,
    (SELECT rows FROM payload)
  );

  GET DIAGNOSTICS v_factor_inserted = ROW_COUNT;

  WITH lines AS MATERIALIZED (
    SELECT line::jsonb AS item, ord
    FROM regexp_split_to_table(p_rows_ndjson, E'\n') WITH ORDINALITY AS x(line, ord)
    WHERE btrim(line) <> ''
      AND line::jsonb->>'table_kind' = 'RANKS'
  ),
  payload AS (
    SELECT coalesce(jsonb_agg(item->'row' ORDER BY ord), '[]'::jsonb) AS rows
    FROM lines
  )
  INSERT INTO private.luna_research_factor_ranks_v2
  SELECT *
  FROM jsonb_populate_recordset(
    NULL::private.luna_research_factor_ranks_v2,
    (SELECT rows FROM payload)
  );

  GET DIAGNOSTICS v_rank_inserted = ROW_COUNT;

  v_after := public.luna_get_monthly_factor_archive_signature_v1(p_dataset_id, p_month_end);
  IF (v_after->>'factor_row_count')::bigint <> v_manifest.factor_row_count
     OR (v_after->>'rank_row_count')::bigint <> v_manifest.rank_row_count
     OR v_after->>'factor_source_md5' IS DISTINCT FROM v_manifest.factor_source_md5
     OR v_after->>'rank_source_md5' IS DISTINCT FROM v_manifest.rank_source_md5 THEN
    RAISE EXCEPTION 'RESTORE_POST_INSERT_SOURCE_SIGNATURE_MISMATCH';
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'status', 'RESTORED_AND_POSTCHECK_VERIFIED',
    'dataset_id', p_dataset_id,
    'month_end', p_month_end,
    'factor_rows_restored', v_factor_inserted,
    'rank_rows_restored', v_rank_inserted,
    'source_signature', v_after,
    'rank_precision_rebuild', false
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.luna_list_monthly_factor_archive_months_v2(
  p_dataset_id uuid,
  p_before date DEFAULT date '2026-06-01'
)
RETURNS jsonb
LANGUAGE sql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'private'
AS $function$
  SELECT coalesce(jsonb_agg(to_jsonb(m) ORDER BY m.month_end), '[]'::jsonb)
  FROM private.luna_monthly_factor_archive_manifest_v2 m
  WHERE m.dataset_id = p_dataset_id
    AND m.month_end < p_before
    AND m.status = 'VERIFIED';
$function$;

REVOKE ALL ON FUNCTION public.luna_export_monthly_factor_archive_ndjson_page_v2(uuid,date,text,text,text,integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.luna_export_monthly_factor_archive_ndjson_page_v2(uuid,date,text,text,text,integer)
  TO service_role;

REVOKE ALL ON FUNCTION public.luna_get_monthly_factor_archive_manifest_v2(uuid,date)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.luna_get_monthly_factor_archive_manifest_v2(uuid,date)
  TO service_role;

REVOKE ALL ON FUNCTION public.luna_record_monthly_factor_archive_manifest_v2(uuid,date,text,text,text,bigint,bigint,text,text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.luna_record_monthly_factor_archive_manifest_v2(uuid,date,text,text,text,bigint,bigint,text,text)
  TO service_role;

REVOKE ALL ON FUNCTION public.luna_restore_monthly_factor_archive_ndjson_v2(uuid,date,text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.luna_restore_monthly_factor_archive_ndjson_v2(uuid,date,text)
  TO service_role;

REVOKE ALL ON FUNCTION public.luna_list_monthly_factor_archive_months_v2(uuid,date)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.luna_list_monthly_factor_archive_months_v2(uuid,date)
  TO service_role;
