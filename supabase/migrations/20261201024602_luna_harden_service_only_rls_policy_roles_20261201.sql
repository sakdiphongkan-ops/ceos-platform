DO $migration$
DECLARE r record;
DECLARE v_changed integer := 0;
BEGIN
  FOR r IN
    SELECT schemaname, tablename, policyname
    FROM pg_policies
    WHERE 'public' = ANY(roles)
      AND qual = '(( SELECT auth.role() AS role) = ''service_role''::text)'
      AND with_check = '(( SELECT auth.role() AS role) = ''service_role''::text)'
  LOOP
    EXECUTE format(
      'ALTER POLICY %I ON %I.%I TO service_role',
      r.policyname, r.schemaname, r.tablename
    );
    v_changed := v_changed + 1;
  END LOOP;

  RAISE NOTICE 'Hardened % explicit service-role policies', v_changed;
END
$migration$;
