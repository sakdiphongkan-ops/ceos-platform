
-- Disable the legacy M1 archive prune RPC. The v1 archive manifest does not
-- bind its VERIFIED state to a source-content signature, so it must never
-- authorize TRUNCATE. Use the v2 source-MD5 guarded prune path only.

CREATE OR REPLACE FUNCTION public.luna_prune_m1_volume_bars_after_verified_archive_v1()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog'
AS $function$
BEGIN
  RAISE EXCEPTION USING
    ERRCODE = '55000',
    MESSAGE = 'LEGACY_M1_ARCHIVE_PRUNE_DISABLED_USE_VERIFIED_V2';
END;
$function$;

REVOKE ALL ON FUNCTION public.luna_prune_m1_volume_bars_after_verified_archive_v1()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.luna_prune_m1_volume_bars_after_verified_archive_v1()
  TO service_role;

COMMENT ON FUNCTION public.luna_prune_m1_volume_bars_after_verified_archive_v1() IS
  'Disabled fail-closed: legacy v1 manifest lacks a source-content checksum. Use the v2 source-signature-verified archive and prune path only.';
