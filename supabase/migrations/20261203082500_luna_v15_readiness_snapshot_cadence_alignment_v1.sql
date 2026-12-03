-- Align OBSERVE readiness with the production scheduler's 15-minute cadence.
-- Snapshots may be up to 17 minutes old (15-minute interval + 2-minute scheduler tolerance).
-- The engine cycle independently rejects TopTrader trade timestamps older than 2 minutes.
CREATE OR REPLACE FUNCTION public.luna_get_15m_shadow_readiness(p_strategy_version text DEFAULT 'luna-th1h-v1.5.0-qualitygate-research'::text, p_session_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $function$
DECLARE
  v_session_id uuid;
  v_binding record;
  v_registry record;
  v_engine record;
  v_experiment record;
  v_source_authorized boolean := false;
  v_min_history_bars integer := 50;
  v_latest_verified_bar timestamptz;
  v_latest_toptrader_ts timestamptz;
  v_toptrader_feed_fresh boolean := false;
  v_symbols_with_quality_history integer := 0;
  v_engine_eligible_symbols integer := 0;
  v_blockers text[] := '{}'::text[];
  v_is_v15 boolean := p_strategy_version='luna-th1h-v1.5.0-qualitygate-research';
BEGIN
  IF p_session_id IS NULL THEN
    SELECT id INTO v_session_id
    FROM public.luna_sessions
    WHERE session_date=(now() AT TIME ZONE 'Asia/Bangkok')::date
      AND strategy_version=p_strategy_version
      AND status='OPEN'
    ORDER BY started_at DESC LIMIT 1;
  ELSE
    v_session_id:=p_session_id;
  END IF;

  SELECT strategy_version,execution_mode,enabled,config
  INTO v_binding
  FROM public.luna_strategy_bindings
  WHERE strategy_version=p_strategy_version
  ORDER BY created_at DESC
  LIMIT 1;

  v_min_history_bars := greatest(
    coalesce(nullif(v_binding.config->>'min_history_bars','')::integer,50),
    1
  );

  SELECT strategy_version,lifecycle_stage,enabled_for_research,enabled_for_paper,
         enabled_for_customer,evidence_ref
  INTO v_registry
  FROM public.luna_strategy_registry
  WHERE strategy_version=p_strategy_version
  LIMIT 1;

  SELECT mode,status,protocol,experiment_code
  INTO v_experiment
  FROM public.luna_live_experiments
  WHERE strategy_version=p_strategy_version
    AND experiment_code = CASE
      WHEN v_is_v15 THEN 'LUNA-15M-QUALITYGATE-V15'
      ELSE 'LUNA-15M-SHADOW-V1'
    END
  ORDER BY created_at DESC
  LIMIT 1;

  -- The authoritative v2 engine emits eligible_symbols_50_verified_bars.
  -- Prefer that field; retain the old key only as a compatibility fallback
  -- for legacy event snapshots. This avoids accepting the legacy 20-bar count.
  SELECT
    payload->>'engine_state' AS engine_state,
    coalesce(payload->>'eligible_symbols_50_verified_bars',
             payload->>'eligible_symbols') AS eligible_symbols,
    payload->>'buy_candidates' AS buy_candidates,
    payload->>'sell_candidates' AS sell_candidates,
    payload->>'verified_latest_bar_symbols' AS verified_latest_bar_symbols,
    payload->>'latest_source' AS latest_source,
    payload->'blockers' AS blockers,
    created_at
  INTO v_engine
  FROM public.luna_live_experiment_events
  WHERE strategy_version=p_strategy_version
    AND event_type='ENGINE_SNAPSHOT'
    AND session_id=v_session_id
    AND experiment_id = (
      SELECT e.id
      FROM public.luna_live_experiments e
      WHERE e.strategy_version=p_strategy_version
        AND e.experiment_code = CASE
          WHEN v_is_v15 THEN 'LUNA-15M-QUALITYGATE-V15'
          ELSE 'LUNA-15M-SHADOW-V1'
        END
      ORDER BY e.created_at DESC
      LIMIT 1
    )
  ORDER BY created_at DESC
  LIMIT 1;

  -- Expire old OBSERVE_READY snapshots. The v1.5 cycle refreshes an
  -- ENGINE_SNAPSHOT only after its authoritative TopTrader timestamp passes
  -- the two-minute freshness gate.
  IF v_is_v15 AND (
    v_engine.created_at IS NULL
    OR v_engine.created_at < now() - interval '17 minutes'
    OR v_engine.created_at > now() + interval '2 seconds'
  ) THEN
    v_blockers:=array_append(v_blockers,'STALE_OR_MISSING_ENGINE_SNAPSHOT');
  END IF;

  -- Snapshot cadence and authoritative feed freshness are independent gates.
  -- A recent engine snapshot must never mask a TopTrader stream that stopped afterward.
  IF v_is_v15 THEN
    SELECT max(nullif(raw->>'trade_datetime','')::timestamptz)
    INTO v_latest_toptrader_ts
    FROM public.luna_market_ticks
    WHERE session_id=v_session_id
      AND last IS NOT NULL
      AND source='TOPTRADER_REALTIME'
      AND nullif(raw->>'trade_datetime','') IS NOT NULL;

    v_toptrader_feed_fresh := v_latest_toptrader_ts IS NOT NULL
      AND v_latest_toptrader_ts >= now() - interval '2 minutes'
      AND v_latest_toptrader_ts <= now() + interval '2 seconds';

    IF NOT v_toptrader_feed_fresh THEN
      v_blockers:=array_append(v_blockers,'STALE_OR_FUTURE_TOPTRADER_FEED');
    END IF;
  END IF;

    v_engine_eligible_symbols := coalesce(nullif(v_engine.eligible_symbols,'')::integer,0);

  SELECT EXISTS (
    SELECT 1
    FROM public.luna_verified_market_sources s
    WHERE upper(s.source_code)=upper(coalesce(v_engine.latest_source,''))
      AND s.configured IS TRUE
      AND s.enabled IS TRUE
      AND s.execution_grade IS TRUE
      AND s.book_grade IS TRUE
  ) INTO v_source_authorized;

  SELECT max(b.bar_end)
  INTO v_latest_verified_bar
  FROM public.luna_shadow_15m_bars b
  WHERE b.session_id=v_session_id
    AND upper(b.source)='TOPTRADER_REALTIME'
    AND b.verified_book_tick_count>0
    AND b.open>0 AND b.high>0 AND b.low>0 AND b.close>0;

  IF v_latest_verified_bar IS NOT NULL THEN
    SELECT count(*)::integer
    INTO v_symbols_with_quality_history
    FROM (
      SELECT b.symbol
      FROM public.luna_shadow_15m_bars b
      JOIN public.luna_sessions s ON s.id=b.session_id
      WHERE s.strategy_version=p_strategy_version
        AND b.bar_end<=v_latest_verified_bar
        AND b.bar_end>=v_latest_verified_bar-interval '10 days'
        AND s.session_date<=(v_latest_verified_bar AT TIME ZONE 'Asia/Bangkok')::date
        AND upper(b.source)='TOPTRADER_REALTIME'
        AND b.verified_book_tick_count>0
        AND b.open>0 AND b.high>0 AND b.low>0 AND b.close>0
      GROUP BY b.symbol
      HAVING count(*)>=v_min_history_bars
    ) eligible_symbols;
  END IF;

  IF v_session_id IS NULL THEN
    v_blockers:=array_append(v_blockers,'NO_OPEN_SESSION');
  END IF;
  IF v_registry.strategy_version IS NULL THEN
    v_blockers:=array_append(v_blockers,'STRATEGY_NOT_REGISTERED');
  END IF;
  IF v_binding.strategy_version IS NULL THEN
    v_blockers:=array_append(v_blockers,'NO_SHADOW_BINDING');
  END IF;
  IF v_binding.strategy_version IS NOT NULL AND NOT coalesce(v_binding.enabled,false) THEN
    v_blockers:=array_append(v_blockers,'SHADOW_BINDING_DISABLED');
  END IF;
  IF v_engine.engine_state IS NULL THEN
    v_blockers:=array_append(v_blockers,'ENGINE_NOT_RUN');
  END IF;
  IF v_engine_eligible_symbols=0 THEN
    v_blockers:=array_append(v_blockers,'INSUFFICIENT_15M_HISTORY');
  END IF;
  IF v_symbols_with_quality_history=0 THEN
    v_blockers:=array_append(v_blockers,'QUALITY_GATE_50_BAR_HISTORY_NOT_READY');
  END IF;
  IF coalesce((v_engine.verified_latest_bar_symbols)::integer,0)=0 THEN
    v_blockers:=array_append(v_blockers,'NO_VERIFIED_EXECUTION_BOOK');
  END IF;
  IF v_engine.engine_state IS NOT NULL
     AND (v_engine.latest_source IS NULL OR NOT v_source_authorized) THEN
    v_blockers:=array_append(v_blockers,'UNVERIFIED_FEED_SOURCE');
  END IF;

  -- A readiness result for v1.5 must certify OBSERVE-only controls, never paper orders.
  IF v_is_v15 THEN
    IF v_experiment.experiment_code IS NULL THEN
      v_blockers:=array_append(v_blockers,'OBSERVE_EXPERIMENT_MISSING');
    ELSIF v_experiment.status <> 'RUNNING' OR upper(coalesce(v_experiment.mode,'')) <> 'OBSERVE' THEN
      v_blockers:=array_append(v_blockers,'OBSERVE_EXPERIMENT_NOT_RUNNING');
    END IF;
    IF coalesce(v_experiment.protocol->>'paper_only','false') <> 'true'
       OR coalesce(v_experiment.protocol->>'orders_allowed','false') <> 'false'
       OR coalesce(v_experiment.protocol->>'signal_table_writes_allowed','false') <> 'false'
       OR coalesce(v_experiment.protocol->>'live_allowed','false') = 'true' THEN
      v_blockers:=array_append(v_blockers,'OBSERVE_EXPERIMENT_PROTOCOL_MISMATCH');
    END IF;
    IF coalesce(v_binding.config->>'orders_allowed','false') = 'true'
       OR coalesce(v_binding.config->>'paper_orders_allowed','false') = 'true'
       OR coalesce(v_binding.config->>'live_execution_allowed','false') = 'true' THEN
      v_blockers:=array_append(v_blockers,'OBSERVE_BINDING_ORDER_PERMISSION_MISMATCH');
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'ok',true,
    'strategy_version',p_strategy_version,
    'session_id',v_session_id,
    'shadow_enabled',coalesce(v_binding.enabled,false),
    'shadow_mode',coalesce(v_binding.config->>'shadow_mode',''),
    'orders_allowed',false,
    'binding_orders_allowed',coalesce((v_binding.config->>'orders_allowed')='true',false),
    'live_execution_allowed',false,
    'verified_book_required',coalesce((v_binding.config->>'verified_book_required')='true',false),
    'price_only_fallback',coalesce((v_binding.config->>'price_only_fallback')='true',false),
    'oos_holdout_required',coalesce((v_binding.config->>'oos_holdout_required')='true',false),
    'experiment_code',v_experiment.experiment_code,
    'experiment_mode',v_experiment.mode,
    'experiment_status',v_experiment.status,
    'engine_state',v_engine.engine_state,
    'eligible_symbols',v_engine_eligible_symbols,
    'buy_candidates',coalesce((v_engine.buy_candidates)::integer,0),
    'sell_candidates',coalesce((v_engine.sell_candidates)::integer,0),
    'verified_latest_bar_symbols',coalesce((v_engine.verified_latest_bar_symbols)::integer,0),
    'latest_source',v_engine.latest_source,
    'latest_source_authorized',v_source_authorized,
    'latest_toptrader_trade_ts',v_latest_toptrader_ts,
    'toptrader_feed_fresh',v_toptrader_feed_fresh,
    'last_engine_update',v_engine.created_at,
    'latest_verified_bar_end',v_latest_verified_bar,
    'min_history_bars',v_min_history_bars,
    'symbols_with_quality_gate_history',v_symbols_with_quality_history,
    'registry_lifecycle',v_registry.lifecycle_stage,
    'registry_enabled_for_paper',coalesce(v_registry.enabled_for_paper,false),
    'promotion_status',case when cardinality(v_blockers)=0 then 'OBSERVE_READY' else 'BLOCKED' end,
    'blockers',to_jsonb(v_blockers),
    'paper_ready',false,
    'paper_order_created',false,
    'live_order_created',false,
    'live_execution_allowed',false
  );
END;
$function$
;
