CREATE OR REPLACE FUNCTION public.luna_prune_monthly_factor_archive_v1(
  p_dataset_id uuid DEFAULT '1af83c59-a56f-461f-b03e-f3d04e67e384',
  p_before date DEFAULT '2026-06-01'
)
RETURNS jsonb
LANGUAGE sql
SECURITY DEFINER
SET search_path TO 'pg_catalog','private'
AS $function$
  SELECT private.luna_prune_monthly_factor_archive_v1(p_dataset_id,p_before);
$function$;

REVOKE ALL ON FUNCTION public.luna_prune_monthly_factor_archive_v1(uuid,date)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.luna_prune_monthly_factor_archive_v1(uuid,date)
  TO service_role;
