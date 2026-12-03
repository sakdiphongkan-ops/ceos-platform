CREATE OR REPLACE FUNCTION public.luna_run_15m_shadow_cycle_v2(p_session_id uuid DEFAULT NULL::uuid, p_trade_date date DEFAULT CURRENT_DATE)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_session public.luna_sessions%rowtype;
  v_experiment public.luna_live_experiments%rowtype;
  v_latest_ts timestamptz;
  v_cutoff timestamptz;
  v_symbols integer := 0;
  v_eligible_symbols integer := 0;
  v_buy_candidates integer := 0;
  v_sell_candidates integer := 0;
  v_blockers text[] := '{}'::text[];
  v_event_hash text;
  v_existing integer := 0;
  v_latest_source text;
  v_verified_latest_bar integer := 0;
BEGIN
  IF p_session_id IS NULL THEN
    SELECT * INTO v_session
    FROM public.luna_sessions
    WHERE session_date=p_trade_date AND status='OPEN'
    ORDER BY started_at DESC
    LIMIT 1;
  ELSE
    SELECT * INTO v_session
    FROM public.luna_sessions
    WHERE id=p_session_id LIMIT 1;
  END IF;

  IF v_session.id IS NULL THEN
    RETURN jsonb_build_object('ok',false,'status','NO_OPEN_SESSION');
  END IF;

  SELECT * INTO v_experiment
  FROM public.luna_live_experiments
  WHERE experiment_code='LUNA-15M-SHADOW-V1'
    AND status IN ('PLANNED','RUNNING')
  ORDER BY created_at DESC LIMIT 1;

  IF v_experiment.id IS NULL THEN
    RETURN jsonb_build_object('ok',false,'status','NO_SHADOW_EXPERIMENT');
  END IF;

  SELECT max(ts) INTO v_latest_ts
  FROM public.luna_market_ticks
  WHERE session_id=v_session.id
    AND last IS NOT NULL
    AND source IN ('tradingview-public-screener','set.or.th','TOPTRADER_REALTIME');

  IF v_latest_ts IS NULL THEN
    RETURN jsonb_build_object(
      'ok',true,'status','BLOCKED','state','NO_ALLOWED_RESEARCH_SOURCE',
      'session_id',v_session.id,'no_order_created',true
    );
  END IF;

  IF v_latest_ts < now() - interval '2 minutes' THEN
    RETURN jsonb_build_object(
      'ok',true,'status','BLOCKED','state','STALE_MARKET_TICK_FEED',
      'session_id',v_session.id,'latest_tick_ts',v_latest_ts,
      'age_seconds',greatest(0,extract(epoch FROM (now()-v_latest_ts))::integer),
      'no_order_created',true
    );
  END IF;

  -- At a 15-minute boundary, the prior bucket is complete even if the last trade tick
  -- arrived just before the boundary. This lets the closing bar be finalized in the
  -- scheduler's short post-close grace window without inventing prices or orders.
  v_cutoff := greatest(
    to_timestamp(floor(extract(epoch FROM v_latest_ts)/900)*900),
    to_timestamp(floor(extract(epoch FROM now())/900)*900)
  );

  WITH raw AS (
    SELECT
      t.session_id,
      t.symbol,
      event.event_ts AS ts,
      event.trade_price AS last,
      t.bid,
      t.ask,
      t.bid_size,
      t.ask_size,
      t.source,
      to_timestamp(floor(extract(epoch FROM event.event_ts)/900)*900) AS bucket_start
    FROM public.luna_market_ticks t
    JOIN public.luna_sessions s ON s.id=t.session_id
    CROSS JOIN LATERAL (
      SELECT
        CASE
          WHEN t.source='TOPTRADER_REALTIME'
            THEN nullif(t.raw->>'trade_datetime','')::timestamptz
          ELSE t.ts
        END AS event_ts,
        CASE
          WHEN t.source='TOPTRADER_REALTIME'
            THEN coalesce(nullif(t.raw->>'trade_price','')::numeric,t.last)
          ELSE t.last
        END AS trade_price
    ) event
    WHERE t.session_id=v_session.id
      AND event.event_ts >= v_cutoff - interval '15 minutes'
      AND event.event_ts < v_cutoff
      AND event.trade_price IS NOT NULL
      AND event.trade_price > 0
      AND (
        t.source <> 'TOPTRADER_REALTIME'
        OR nullif(t.raw->>'trade_datetime','') IS NOT NULL
      )
      AND (
        t.source='TOPTRADER_REALTIME'
        OR NOT EXISTS (
          SELECT 1
          FROM public.luna_market_ticks preferred
          WHERE preferred.session_id=t.session_id
            AND preferred.symbol=t.symbol
            AND preferred.source='TOPTRADER_REALTIME'
            AND nullif(preferred.raw->>'trade_datetime','') IS NOT NULL
            AND (preferred.raw->>'trade_datetime')::timestamptz
              >= to_timestamp(floor(extract(epoch FROM t.ts)/900)*900)
            AND (preferred.raw->>'trade_datetime')::timestamptz
              < to_timestamp(floor(extract(epoch FROM t.ts)/900)*900) + interval '15 minutes'
        )
      )
      AND t.source IN ('tradingview-public-screener','set.or.th','TOPTRADER_REALTIME')
  ),
  grouped AS (
    SELECT
      session_id,symbol,bucket_start,
      min(last) AS low,
      max(last) AS high,
      count(*) AS tick_count,
      count(*) FILTER (WHERE bid IS NOT NULL AND ask IS NOT NULL) AS executable_tick_count,
      count(*) FILTER (
        WHERE bid IS NOT NULL AND ask IS NOT NULL
          AND bid_size IS NOT NULL AND ask_size IS NOT NULL
          AND upper(coalesce(source,'')) IN ('SETTRADE','SETTRADE_REALTIME','SETTRADE-REALTIME','TOPTRADER_REALTIME')
      ) AS verified_book_tick_count
    FROM raw
    GROUP BY session_id,symbol,bucket_start
  ),
  opens AS (
    SELECT DISTINCT ON (session_id,symbol,bucket_start)
      session_id,symbol,bucket_start,last AS open_price
    FROM raw
    ORDER BY session_id,symbol,bucket_start,ts ASC
  ),
  closes AS (
    SELECT DISTINCT ON (session_id,symbol,bucket_start)
      session_id,symbol,bucket_start,last AS close_price,source
    FROM raw
    ORDER BY session_id,symbol,bucket_start,ts DESC
  )
  INSERT INTO public.luna_shadow_15m_bars(
    session_id,symbol,bar_end,bar_start,open,high,low,close,
    tick_count,executable_tick_count,verified_book_tick_count,source,completed_at
  )
  SELECT
    g.session_id,g.symbol,g.bucket_start+interval '15 minutes',g.bucket_start,
    o.open_price,g.high,g.low,c.close_price,
    g.tick_count,g.executable_tick_count,g.verified_book_tick_count,c.source,now()
  FROM grouped g
  JOIN opens o USING(session_id,symbol,bucket_start)
  JOIN closes c USING(session_id,symbol,bucket_start)
  ON CONFLICT(session_id,symbol,bar_end) DO UPDATE SET
    open=excluded.open,high=excluded.high,low=excluded.low,close=excluded.close,
    tick_count=excluded.tick_count,executable_tick_count=excluded.executable_tick_count,
    verified_book_tick_count=excluded.verified_book_tick_count,source=excluded.source,completed_at=now();

  WITH latest AS (
    SELECT DISTINCT ON (symbol) symbol,bar_end,source,verified_book_tick_count
    FROM public.luna_shadow_15m_bars
    WHERE bar_end <= v_cutoff
      AND source IN ('tradingview-public-screener','set.or.th','TOPTRADER_REALTIME')
    ORDER BY symbol,bar_end DESC
  )
  SELECT count(*),count(*) FILTER (WHERE verified_book_tick_count>0)
  INTO v_symbols,v_verified_latest_bar
  FROM latest;

  SELECT source INTO v_latest_source
  FROM public.luna_shadow_15m_bars
  WHERE bar_end=v_cutoff
    AND source IN ('tradingview-public-screener','set.or.th','TOPTRADER_REALTIME')
  ORDER BY completed_at DESC LIMIT 1;

  WITH RECURSIVE
  ordered AS (
    SELECT b.symbol,b.bar_end,b.close,b.verified_book_tick_count,
           count(*) OVER(PARTITION BY b.symbol) AS bar_count,
           lag(b.close,1) OVER(PARTITION BY b.symbol ORDER BY b.bar_end) AS prev_close,
           row_number() OVER(PARTITION BY b.symbol ORDER BY b.bar_end) AS rn
    FROM public.luna_shadow_15m_bars b
    WHERE b.bar_end <= v_cutoff
      AND b.bar_end >= v_cutoff-interval '10 days'
      AND b.source IN ('tradingview-public-screener','set.or.th','TOPTRADER_REALTIME')
  ),
  ema AS (
    SELECT o.symbol,o.bar_end,o.close,o.prev_close,o.verified_book_tick_count,o.bar_count,o.rn,
           round(o.close,8)::numeric AS ema5,round(o.close,8)::numeric AS ema20
    FROM ordered o WHERE o.rn=1
    UNION ALL
    SELECT n.symbol,n.bar_end,n.close,n.prev_close,n.verified_book_tick_count,n.bar_count,n.rn,
           round(n.close*(2.0/6.0)+p.ema5*(1.0-2.0/6.0),8)::numeric,
           round(n.close*(2.0/21.0)+p.ema20*(1.0-2.0/21.0),8)::numeric
    FROM ema p JOIN ordered n ON n.symbol=p.symbol AND n.rn=p.rn+1
  ),
  latest_calc AS (
    SELECT DISTINCT ON (symbol) symbol,bar_end,close,ema5,ema20,prev_close,bar_count
    FROM ema ORDER BY symbol,bar_end DESC
  )
  SELECT
    count(*) FILTER (WHERE bar_count>=20),
    count(*) FILTER (WHERE bar_count>=20 AND close>ema20 AND ema5>ema20 AND prev_close IS NOT NULL AND close>prev_close),
    count(*) FILTER (WHERE bar_count>=20 AND close<ema20 AND ema5<ema20 AND prev_close IS NOT NULL AND close<prev_close)
  INTO v_eligible_symbols,v_buy_candidates,v_sell_candidates
  FROM latest_calc;

  IF v_eligible_symbols=0 THEN v_blockers:=array_append(v_blockers,'INSUFFICIENT_15M_HISTORY'); END IF;
  IF v_verified_latest_bar=0 THEN v_blockers:=array_append(v_blockers,'NO_VERIFIED_EXECUTION_BOOK'); END IF;
  IF v_latest_source IS NULL OR upper(v_latest_source) NOT IN ('SETTRADE','SETTRADE_REALTIME','SETTRADE-REALTIME','TOPTRADER_REALTIME') THEN
    v_blockers:=array_append(v_blockers,'UNVERIFIED_FEED_SOURCE');
  END IF;

  v_event_hash:=md5(coalesce(v_session.id::text,'')||'|15m-engine-v4-universe|'||v_cutoff::text||'|57471b61b55ed6ccee05ebdbbaa36f2d3ff33923');
  SELECT count(*) INTO v_existing FROM public.luna_live_experiment_events WHERE experiment_id=v_experiment.id AND event_hash=v_event_hash;

  IF v_existing=0 THEN
    INSERT INTO public.luna_live_experiment_events(
      experiment_id,session_id,ts,event_type,symbol,strategy_version,severity,payload,source,event_hash
    )
    VALUES(
      v_experiment.id,v_session.id,v_cutoff,'ENGINE_SNAPSHOT',NULL,
      'luna-th1h-v1.4.0-15m-riskgated',
      CASE WHEN cardinality(v_blockers)>0 THEN 'WARN' ELSE 'INFO' END,
      jsonb_build_object(
        'engine_state','CALCULATED_OBSERVE_ONLY',
        'engine_revision','15m-engine-v4-universe',
        'reference_formula','completed_15m_bars + EMA5/EMA20 + 1-bar momentum',
        'code_revision','57471b61b55ed6ccee05ebdbbaa36f2d3ff33923',
        'cutoff',v_cutoff,'symbols_with_bars',v_symbols,'eligible_symbols',v_eligible_symbols,
        'buy_candidates',v_buy_candidates,'sell_candidates',v_sell_candidates,
        'verified_latest_bar_symbols',v_verified_latest_bar,'latest_source',v_latest_source,
        'research_sources',jsonb_build_array('tradingview-public-screener','set.or.th','TOPTRADER_REALTIME'),
        'blockers',to_jsonb(v_blockers),'signal_table_write',false,'paper_order_created',false,'live_order_created',false
      ),
      'luna_run_15m_shadow_cycle_v2',v_event_hash
    );
  END IF;

  RETURN jsonb_build_object(
    'ok',true,'status',case when cardinality(v_blockers)=0 then 'READY' else 'BLOCKED' end,
    'engine_state','CALCULATED_OBSERVE_ONLY','engine_revision','15m-engine-v4-universe',
    'session_id',v_session.id,'strategy_version','luna-th1h-v1.4.0-15m-riskgated',
    'bar_end',v_cutoff,'symbols_with_bars',v_symbols,'eligible_symbols',v_eligible_symbols,
    'buy_candidates',v_buy_candidates,'sell_candidates',v_sell_candidates,
    'verified_latest_bar_symbols',v_verified_latest_bar,'latest_source',v_latest_source,
    'research_sources',jsonb_build_array('tradingview-public-screener','set.or.th','TOPTRADER_REALTIME'),
    'blockers',to_jsonb(v_blockers),'paper_order_created',false,'live_order_created',false
  );
END;
$function$;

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
     or not ((v_hm >= 600 and v_hm < 750) or (v_hm >= 870 and v_hm < 990)) then
    return jsonb_build_object(
      'ok',true,'status','OUTSIDE_MARKET_WINDOW','trade_date',v_trade_date,'no_order_created',true
    );
  end if;

  select public.luna_ensure_intraday_session_open(v_trade_date) into v_maintenance;

  select id into v_session_id
  from public.luna_sessions
  where session_date=v_trade_date and strategy_version='luna-th1h-v1.5.0-qualitygate-research' and status='OPEN'
  order by started_at desc limit 1;

  -- Keep the market session available for verified quote ingestion, but stop research writes at quota.
  IF coalesce((private.luna_storage_status_v1()->>'research_writes_allowed')::boolean,false) IS NOT TRUE THEN
    RETURN jsonb_build_object(
      'ok',false,
      'status','SESSION_OPEN_RESEARCH_BLOCKED_STORAGE_GOVERNOR',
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
      SELECT public.luna_materialize_15m_shadow_decisions(
        v_session_id,'luna-th1h-v1.4.0-15m-riskgated',v_bar_end
      ) INTO v_decisions;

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
    'legacy_decisions',coalesce(v_decisions,'{}'::jsonb),
    'quality_gate',coalesce(v_qualitygate,'{}'::jsonb)
  );
end;
$function$;

-- Disable the separate v1.5 materializer; the combined scheduler now owns bar-to-decision sequencing.
-- Remove only a stale standalone materializer job. Never assume pg_cron IDs
-- are stable across deployments, and never remove the authoritative combined scheduler.
DO $luna_v15_remove_legacy_materializer$
DECLARE
  v_job_id bigint;
BEGIN
  FOR v_job_id IN
    SELECT jobid
    FROM cron.job
    WHERE command ILIKE '%luna_materialize_15m_shadow_decisions%'
      AND command NOT ILIKE '%luna_run_15m_shadow_scheduler%'
      AND jobname IS DISTINCT FROM 'luna-15m-shadow-every-minute-v2'
  LOOP
    PERFORM cron.unschedule(v_job_id);
  END LOOP;
END;
$luna_v15_remove_legacy_materializer$;