-- Remove AKS from the current SET universe after the official delisting date.
-- Historical raw prices are preserved. No price rows, fills, orders or portfolio
-- records are deleted or rewritten.

UPDATE public.luna_universe
SET is_active = false,
    source = 'SET_OFFICIAL_DELISTING_NOTICE',
    source_updated_at = '2026-10-01 08:42:00+07'::timestamptz,
    ingested_at = now()
WHERE symbol = 'AKS'
  AND market = 'SET'
  AND is_active IS TRUE;

UPDATE public.luna_research_ingest_symbols
SET status = 'SKIPPED',
    row_count = 0,
    error = 'RETIRED_FROM_SET_EFFECTIVE_2026-10-23; final trading date 2026-10-22; official SET notice 2026-10-01 08:42 (news id 106962901); historical rows preserved',
    finished_at = now(),
    updated_at = now()
WHERE dataset_id = '1af83c59-a56f-461f-b03e-f3d04e67e384'
  AND symbol = 'AKS'
  AND status = 'FAILED';

-- Record the point-in-time symbol event without changing any historical prices.
UPDATE public.luna_research_datasets d
SET metadata = coalesce(d.metadata, '{}'::jsonb) ||
    jsonb_build_object(
      'symbol_mapping_notes',
      CASE
        WHEN EXISTS (
          SELECT 1
          FROM jsonb_array_elements(coalesce(d.metadata->'symbol_mapping_notes','[]'::jsonb)) n
          WHERE n->>'symbol' = 'AKS'
            AND n->>'effective_delisting_date' = '2026-10-23'
        )
        THEN coalesce(d.metadata->'symbol_mapping_notes','[]'::jsonb)
        ELSE coalesce(d.metadata->'symbol_mapping_notes','[]'::jsonb) ||
          jsonb_build_array(jsonb_build_object(
            'symbol','AKS',
            'market','SET',
            'source','SET official delisting notice',
            'reference_url','https://www.set.or.th/th/market/news-and-alert/newsdetails?id=106962901&symbol=AKS',
            'notice_date','2026-10-01',
            'last_trading_date','2026-10-22',
            'effective_delisting_date','2026-10-23',
            'action','current universe is_active=false; historical price rows preserved'
          ))
      END
    )
WHERE d.id = '1af83c59-a56f-461f-b03e-f3d04e67e384';

-- Refresh only the dataset manifest/coverage metadata from preserved source rows.
SELECT private.luna_refresh_research_dataset_manifest_v1();
