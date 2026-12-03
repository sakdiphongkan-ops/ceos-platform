-- Require an exact, currently-running PAPER experiment to authorize new paper orders
-- and fill transitions. OBSERVE-only or orphaned runtimes must fail closed.
-- Cancellations/rejections remain allowed so reservations can be released.

CREATE OR REPLACE FUNCTION public.luna_require_explicit_paper_experiment_authority_v1()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
DECLARE
  v_experiment public.luna_live_experiments%ROWTYPE;
BEGIN
  -- Permit order cancellation/rejection so an operator can release reserved cash.
  IF TG_OP = 'UPDATE' AND NEW.status IN ('CANCELLED', 'REJECTED') THEN
    RETURN NEW;
  END IF;

  -- Immutable completed order rows do not need re-authorization for no-op status updates.
  IF TG_OP = 'UPDATE'
     AND OLD.status = NEW.status
     AND NEW.status IN ('FILLED', 'CANCELLED', 'REJECTED') THEN
    RETURN NEW;
  END IF;

  SELECT e.*
    INTO v_experiment
  FROM public.luna_live_experiments e
  WHERE e.experiment_code = NEW.experiment_code
    AND e.strategy_version = NEW.strategy_version
  ORDER BY e.updated_at DESC, e.created_at DESC
  LIMIT 1;

  IF NOT FOUND THEN
    RAISE EXCEPTION USING
      ERRCODE = 'P0001',
      MESSAGE = 'LUNA_PAPER_EXPERIMENT_AUTHORITY_MISSING';
  END IF;

  IF v_experiment.status <> 'RUNNING'
     OR upper(coalesce(v_experiment.mode, '')) <> 'PAPER'
     OR coalesce((v_experiment.protocol->>'paper_only')::boolean, false) IS NOT TRUE
     OR coalesce((v_experiment.protocol->>'orders_allowed')::boolean, false) IS NOT TRUE
     OR coalesce((v_experiment.protocol->>'live_allowed')::boolean, false) IS TRUE
     OR coalesce((v_experiment.protocol->>'live_execution_allowed')::boolean, false) IS TRUE THEN
    RAISE EXCEPTION USING
      ERRCODE = 'P0001',
      MESSAGE = 'LUNA_PAPER_EXPERIMENT_PROTOCOL_DISALLOWS_ORDERS';
  END IF;

  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.luna_require_explicit_paper_experiment_authority_v1()
  FROM PUBLIC, anon, authenticated;

CREATE TRIGGER luna_paper_live_orders_00_experiment_authority_v1
BEFORE INSERT OR UPDATE ON public.luna_paper_live_orders
FOR EACH ROW
EXECUTE FUNCTION public.luna_require_explicit_paper_experiment_authority_v1();

COMMENT ON FUNCTION public.luna_require_explicit_paper_experiment_authority_v1() IS
  'Fail-closed paper order authority gate. Requires an exact matching RUNNING PAPER experiment with paper_only=true, explicit orders_allowed=true, and no live execution permission. Cancellation/rejection transitions remain allowed to release reservations.';
