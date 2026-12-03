CREATE OR REPLACE FUNCTION public.luna_list_verified_m1_volume_archive_manifests_v2(
  p_archive_batch text DEFAULT 'M1_VOLUME_BARS_STALE_V2_20261202'
)
RETURNS jsonb
LANGUAGE sql
SECURITY DEFINER
SET search_path TO 'pg_catalog','private'
AS $function$
  SELECT coalesce(
    jsonb_agg(to_jsonb(m) ORDER BY m.session_date),
    '[]'::jsonb
  )
  FROM private.luna_m1_volume_archive_manifest_v2 m
  WHERE m.archive_batch=p_archive_batch
    AND m.status='VERIFIED';
$function$;

REVOKE ALL ON FUNCTION public.luna_list_verified_m1_volume_archive_manifests_v2(text)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.luna_list_verified_m1_volume_archive_manifests_v2(text)
  TO service_role;
