-- Require at least 80% of the currently active SET/mai universe to have
-- verified two-sided TopTrader books on the exact signal bar before any
-- Paper Order can be inserted or transition to FILLED.
-- This is a hard database guard, independent of UI, binding and scheduler state.

CREATE OR REPLACE FUNCTION public.luna_assert_paper_order_universe_coverage_v1(
  p_session_id uuid,
  p_bar_end timestamptz,
  p_required_coverage_pct numeric DEFAULT 80
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public'
AS $function$
DECLARE
  v_universe_count integer;
  v_covered_count integer;
  v_coverage_pct numeric;
  v_required_pct numeric := greatest(coalesce(p_required_coverage_pct,80),80);
BEGIN
  IF p_session_id IS NULL OR p_bar_end IS NULL THEN
    RAISE EXCEPTION USING
      ERRCODE='P0001',
      MESSAGE='LUNA_PAPER_UNIVERSE_COVERAGE_SESSION_OR_BAR_REQUIRED';
  END IF;

  SELECT count(*)::integer
    INTO v_universe_count
  FROM public.luna_universe
  WHERE is_active IS TRUE
    AND market IN ('SET','mai');

  IF v_universe_count <= 0 THEN
    RAISE EXCEPTION USING
      ERRCODE='P0001',
      MESSAGE='LUNA_PAPER_ACTIVE_UNIVERSE_EMPTY';
  END IF;

  SELECT count(DISTINCT b.symbol)::integer
    INTO v_covered_count
  FROM public.luna_shadow_15m_bars b
  JOIN public.luna_universe u
    ON u.symbol=b.symbol
   AND u.is_active IS TRUE
   AND u.market IN ('SET','mai')
  WHERE b.session_id=p_session_id
    AND b.bar_end=p_bar_end
    AND upper(b.source)='TOPTRADER_REALTIME'
    AND b.verified_book_tick_count>0
    AND b.open>0
    AND b.high>0
    AND b.low>0
    AND b.close>0;

  v_coverage_pct := round(v_covered_count::numeric/v_universe_count*100,2);

  IF v_coverage_pct < v_required_pct THEN
    RAISE EXCEPTION USING
      ERRCODE='P0001',
      MESSAGE=format(
        'LUNA_PAPER_UNIVERSE_BOOK_COVERAGE_BELOW_MINIMUM: %s of %s (%s%%), required %s%%',
        v_covered_count,v_universe_count,v_coverage_pct,v_required_pct
      );
  END IF;

  RETURN jsonb_build_object(
    'ok',true,
    'universe_count',v_universe_count,
    'verified_symbols',v_covered_count,
    'coverage_pct',v_coverage_pct,
    'required_coverage_pct',v_required_pct,
    'session_id',p_session_id,
    'bar_end',p_bar_end
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.luna_assert_paper_order_universe_coverage_v1(uuid,timestamp with time zone,numeric)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.luna_assert_paper_order_universe_coverage_v1(uuid,timestamp with time zone,numeric)
  TO service_role;

CREATE OR REPLACE FUNCTION public.luna_guard_paper_live_universe_coverage_v1()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
DECLARE
  v_required_pct numeric := 80;
  v_experiment_protocol jsonb;
  v_coverage jsonb;
BEGIN
  -- Always permit cancellations/rejections so cash reservations can be released.
  IF TG_OP='UPDATE' AND NEW.status IN ('CANCELLED','REJECTED') THEN
    RETURN NEW;
  END IF;

  IF NEW.status IN ('CANCELLED','REJECTED') THEN
    RETURN NEW;
  END IF;

  SELECT protocol
    INTO v_experiment_protocol
  FROM public.luna_live_experiments
  WHERE experiment_code=NEW.experiment_code
    AND strategy_version=NEW.strategy_version
  ORDER BY updated_at DESC,created_at DESC
  LIMIT 1;

  IF NOT FOUND THEN
    RAISE EXCEPTION USING
      ERRCODE='P0001',
      MESSAGE='LUNA_PAPER_EXPERIMENT_AUTHORITY_MISSING';
  END IF;

  v_required_pct := greatest(
    coalesce(nullif(v_experiment_protocol->>'minimum_universe_book_coverage_pct','')::numeric,80),
    80
  );

  v_coverage := public.luna_assert_paper_order_universe_coverage_v1(
    NEW.session_id,
    NEW.signal_bar_end,
    v_required_pct
  );

  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.luna_guard_paper_live_universe_coverage_v1()
  FROM PUBLIC, anon, authenticated;

CREATE TRIGGER luna_paper_live_orders_01_universe_coverage_v1
BEFORE INSERT OR UPDATE ON public.luna_paper_live_orders
FOR EACH ROW
EXECUTE FUNCTION public.luna_guard_paper_live_universe_coverage_v1();

COMMENT ON FUNCTION public.luna_assert_paper_order_universe_coverage_v1(uuid,timestamp with time zone,numeric) IS
  'Fail-closed Paper Order coverage gate. Requires at least 80% of the currently active SET/mai universe to have a verified TopTrader two-sided 15m bar on the exact signal bar.';
COMMENT ON FUNCTION public.luna_guard_paper_live_universe_coverage_v1() IS
  'Database trigger for luna_paper_live_orders; enforces the active SET/mai universe verified-book coverage floor before new orders or fills. Cancellation/rejection remains permitted.';
