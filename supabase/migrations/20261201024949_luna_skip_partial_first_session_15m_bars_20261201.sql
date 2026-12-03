CREATE OR REPLACE FUNCTION public.luna_run_15m_shadow_scheduler()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog'
AS $function$
declare
  v_session_id uuid;
  v_trade_date date := (now() at time zone 'Asia/Bangkok')::date;
  v_hm int := extract(hour from (now() at time zone 'Asia/Bangkok'))::int*60
            + extract(minute from (now() at time zone 'Asia/Bangkok'))::int;
  v_dow int := extract(isodow from (now() at time zone 'Asia/Bangkok'))::int;
  v_maintenance jsonb;
  v_engine jsonb;
  v_decisions jsonb;
  v_qualitygate jsonb;
  v_bar_end timestamptz;
  v_bar_symbols integer := 0;
begin
  if v_dow > 5
     or not public.luna_is_set_trading_day(v_trade_date)
     or not ((v_hm >= 600 and v_hm <= 750) or (v_hm >= 870 and v_hm <= 990)) then
    return jsonb_build_object(
      'ok',true,'status','OUTSIDE_MARKET_WINDOW','trade_date',v_trade_date,'no_order_created',true
    );
  end if;

  -- Do not materialize the pre-open bucket as a completed trading bar.
  -- The first full bars end at 10:15 and 14:45 BKK, not at the session-open boundaries.
  if v_hm in (600,870) then
    return jsonb_build_object(
      'ok',true,
      'status','WAITING_FOR_FIRST_FULL_15M_BAR',
      'trade_date',v_trade_date,
      'local_minute',v_hm,
      'next_full_bar_end',case when v_hm=600 then '10:15' else '14:45' end,
      'paper_only',true,
      'orders_created',false,
      'paper_orders_created',false,
      'live_orders_created',false,
      'live_execution_allowed',false
    );
  end if;

  select public.luna_ensure_intraday_session_open(v_trade_date) into v_maintenance;

  select id into v_session_id
  from public.luna_sessions
  where session_date=v_trade_date and strategy_version='luna-th1h-v1.5.0-qualitygate-research' and status='OPEN'
  order by started_at desc limit 1;

  -- Keep the market session available for verified quote ingestion, but stop research writes at quota.
  IF coalesce((private.luna_storage_status_v1()->>'paper_operational_writes_allowed')::boolean,false) IS NOT TRUE THEN
    RETURN jsonb_build_object(
      'ok',false,
      'status','SESSION_OPEN_PAPER_STORAGE_BLOCKED_GOVERNOR',
      'trade_date',v_trade_date,
      'session_id',v_session_id,
      'maintenance',v_maintenance,
      'storage',private.luna_storage_status_v1(),
      'research_cycle_started',false,
      'orders_created',false,
      'live_orders_created',false
    );
  END IF;

  if v_session_id is null then
    return jsonb_build_object(
      'ok',false,'status','NO_OPEN_SESSION','trade_date',v_trade_date,'maintenance',v_maintenance
    );
  end if;

  select public.luna_run_15m_shadow_cycle_v2(v_session_id,v_trade_date) into v_engine;
  v_bar_end := nullif(v_engine->>'bar_end','')::timestamptz;

  IF v_bar_end IS NOT NULL THEN
    SELECT count(*)::integer
      INTO v_bar_symbols
    FROM public.luna_shadow_15m_bars b
    WHERE b.session_id=v_session_id
      AND b.bar_end=v_bar_end
      AND upper(coalesce(b.source,''))='TOPTRADER_REALTIME'
      AND b.tick_count>0
      AND b.verified_book_tick_count>0
      AND b.open>0 AND b.high>0 AND b.low>0 AND b.close>0;

    IF v_bar_symbols>0 THEN
      SELECT public.luna_materialize_15m_qualitygate_v1(
        v_session_id,v_bar_end
      ) INTO v_qualitygate;
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'ok',true,
    'status',CASE WHEN v_bar_symbols>0 THEN 'QUALITY_GATE_MATERIALIZED' ELSE 'NO_VERIFIED_TRADE_BAR' END,
    'paper_only',true,
    'orders_created',false,
    'live_orders_created',false,
    'live_execution_allowed',false,
    'trade_date',v_trade_date,
    'session_id',v_session_id,
    'bar_end',v_bar_end,
    'verified_bar_symbols',v_bar_symbols,
    'maintenance',v_maintenance,
    'engine',v_engine,
    'legacy_decisions',jsonb_build_object('status','SKIPPED_V1_5_VERSION_ISOLATION'),
    'quality_gate',coalesce(v_qualitygate,'{}'::jsonb)
  );
end;
$function$
;
