-- Close review findings for the v1.5 authoritative observer:
-- refresh same-cutoff ENGINE_SNAPSHOT after late-tick recomputation, and
-- explicitly restrict the verified market batch ingestion SECURITY DEFINER RPC.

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
  v_qualitygate jsonb;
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

  IF v_session.status <> 'OPEN' THEN
    RETURN jsonb_build_object('ok',false,'status','SESSION_NOT_OPEN','session_id',v_session.id,'no_order_created',true);
  END IF;

  IF v_session.strategy_version <> 'luna-th1h-v1.5.0-qualitygate-research' THEN
    RETURN jsonb_build_object('ok',false,'status','SESSION_STRATEGY_MISMATCH','expected_strategy','luna-th1h-v1.5.0-qualitygate-research','actual_strategy',v_session.strategy_version,'no_order_created',true);
  END IF;

  SELECT * INTO v_experiment
  FROM public.luna_live_experiments
  WHERE experiment_code='LUNA-15M-QUALITYGATE-V15'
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

  -- V1.5 authoritative history: only actual TOPTRADER_REALTIME verified 15m bars count.
  SELECT count(DISTINCT b.symbol)::integer
    INTO v_symbols
  FROM public.luna_shadow_15m_bars b
  WHERE b.session_id=v_session.id
    AND b.bar_end=v_cutoff
    AND upper(coalesce(b.source,''))='TOPTRADER_REALTIME'
    AND b.tick_count>0
    AND b.verified_book_tick_count>0
    AND b.open>0 AND b.high>0 AND b.low>0 AND b.close>0;

  v_verified_latest_bar := v_symbols;
  v_latest_source := CASE WHEN v_symbols>0 THEN 'TOPTRADER_REALTIME' ELSE NULL END;

  -- Use the single canonical v1.5 formula implementation. Do not calculate
  -- legacy EMA5/EMA20/one-bar candidates in parallel with the actual Quality Gate.
  IF v_verified_latest_bar > 0 THEN
    v_qualitygate := public.luna_materialize_15m_qualitygate_v1(v_session.id,v_cutoff);
  ELSE
    v_qualitygate := jsonb_build_object(
      'ok',true,'status','WAITING_FOR_VERIFIED_TOPTRADER_BAR',
      'inserted',0,'buy_candidates',0,'sell_candidates',0,
      'feed_verified',false,'minimum_history_bars',50,
      'orders_created',false,'paper_orders_created',false,'live_orders_created',false
    );
  END IF;

  -- Eligibility means >=50 valid verified TopTrader bars in the rolling 10-day
  -- history AND a verified bar at this exact cutoff.
  WITH history AS (
    SELECT b.symbol,count(*)::integer AS bars
    FROM public.luna_shadow_15m_bars b
    JOIN public.luna_sessions s ON s.id=b.session_id
    WHERE s.strategy_version='luna-th1h-v1.5.0-qualitygate-research'
      AND b.bar_end<=v_cutoff
      AND b.bar_end>=v_cutoff-interval '10 days'
      AND upper(coalesce(b.source,''))='TOPTRADER_REALTIME'
      AND b.verified_book_tick_count>0
      AND b.open>0 AND b.high>0 AND b.low>0 AND b.close>0
    GROUP BY b.symbol
  ),
  current_bar AS (
    SELECT DISTINCT b.symbol
    FROM public.luna_shadow_15m_bars b
    WHERE b.session_id=v_session.id
      AND b.bar_end=v_cutoff
      AND upper(coalesce(b.source,''))='TOPTRADER_REALTIME'
      AND b.tick_count>0
      AND b.verified_book_tick_count>0
      AND b.open>0 AND b.high>0 AND b.low>0 AND b.close>0
  )
  SELECT count(*)::integer
    INTO v_eligible_symbols
  FROM history h
  JOIN current_bar c USING(symbol)
  WHERE h.bars>=50;

  v_buy_candidates := coalesce((v_qualitygate->>'buy_candidates')::integer,0);
  v_sell_candidates := coalesce((v_qualitygate->>'sell_candidates')::integer,0);

  IF v_eligible_symbols=0 THEN
    v_blockers:=array_append(v_blockers,'INSUFFICIENT_50_VERIFIED_15M_BARS');
  END IF;
  IF v_verified_latest_bar=0 THEN
    v_blockers:=array_append(v_blockers,'NO_VERIFIED_TOPTRADER_15M_BAR');
  END IF;
  IF coalesce((v_qualitygate->>'feed_verified')::boolean,false) IS NOT TRUE THEN
    v_blockers:=array_append(v_blockers,'TOPTRADER_SOURCE_NOT_EXECUTION_GRADE');
  END IF;

  v_event_hash:=md5(coalesce(v_session.id::text,'')||'|15m-qualitygate-v2|'||v_cutoff::text||'|QUALITYGATE_15M_V1');
  SELECT count(*) INTO v_existing
  FROM public.luna_live_experiment_events
  WHERE experiment_id=v_experiment.id AND event_hash=v_event_hash;

  IF v_existing=0 THEN
    INSERT INTO public.luna_live_experiment_events(
      experiment_id,session_id,ts,event_type,symbol,strategy_version,severity,payload,source,event_hash
    )
    VALUES(
      v_experiment.id,v_session.id,v_cutoff,'ENGINE_SNAPSHOT',NULL,
      'luna-th1h-v1.5.0-qualitygate-research',
      CASE WHEN cardinality(v_blockers)>0 THEN 'WARN' ELSE 'INFO' END,
      jsonb_build_object(
        'engine_state','OBSERVE_ONLY_NO_ORDER_ROUTING',
        'engine_revision','15m-qualitygate-v2',
        'reference_formula','verified TOPTRADER_REALTIME 15m bars + EMA8/EMA20/EMA50 + momentum4/momentum16 + ATR14; minimum 50 bars',
        'code_revision','QUALITYGATE_15M_V1',
        'cutoff',v_cutoff,
        'symbols_with_verified_current_bar',v_symbols,
        'eligible_symbols_50_verified_bars',v_eligible_symbols,
        'buy_candidates',v_buy_candidates,
        'sell_candidates',v_sell_candidates,
        'verified_latest_bar_symbols',v_verified_latest_bar,
        'latest_source',v_latest_source,
        'quality_gate',coalesce(v_qualitygate,'{}'::jsonb),
        'blockers',to_jsonb(v_blockers),
        'signal_table_write',false,
        'shadow_decisions_written',coalesce((v_qualitygate->>'inserted')::integer,0),
        'paper_order_created',false,
        'live_order_created',false,
        'paper_ready',false,
        'orders_allowed',false
      ),
      'luna_run_15m_shadow_cycle_v2',v_event_hash
    );
  END IF;

  -- The event_hash is stable per cutoff. A late tick can revise OHLC and decisions
  -- after the first run, so refresh the existing snapshot instead of leaving stale
  -- eligibility/candidate counts for the readiness API.
  UPDATE public.luna_live_experiment_events
  SET ts=v_cutoff,
      severity=CASE WHEN cardinality(v_blockers)>0 THEN 'WARN' ELSE 'INFO' END,
      payload=payload || jsonb_build_object(
        'cutoff',v_cutoff,
        'symbols_with_verified_current_bar',v_symbols,
        'eligible_symbols_50_verified_bars',v_eligible_symbols,
        'buy_candidates',v_buy_candidates,
        'sell_candidates',v_sell_candidates,
        'verified_latest_bar_symbols',v_verified_latest_bar,
        'latest_source',v_latest_source,
        'quality_gate',coalesce(v_qualitygate,'{}'::jsonb),
        'blockers',to_jsonb(v_blockers),
        'shadow_decisions_written',coalesce((v_qualitygate->>'inserted')::integer,0),
        'paper_order_created',false,
        'live_order_created',false,
        'paper_ready',false,
        'orders_allowed',false
      ),
      created_at=now()
  WHERE experiment_id=v_experiment.id
    AND session_id=v_session.id
    AND event_type='ENGINE_SNAPSHOT'
    AND strategy_version='luna-th1h-v1.5.0-qualitygate-research'
    AND event_hash=v_event_hash;

  RETURN jsonb_build_object(
    'ok',true,
    'status',case when cardinality(v_blockers)=0 then 'OBSERVE_READY' else 'OBSERVE_BLOCKED' end,
    'engine_state','OBSERVE_ONLY_NO_ORDER_ROUTING',
    'engine_revision','15m-qualitygate-v2',
    'session_id',v_session.id,
    'strategy_version','luna-th1h-v1.5.0-qualitygate-research',
    'bar_end',v_cutoff,
    'symbols_with_bars',v_symbols,
    'eligible_symbols',v_eligible_symbols,
    'buy_candidates',v_buy_candidates,
    'sell_candidates',v_sell_candidates,
    'verified_latest_bar_symbols',v_verified_latest_bar,
    'latest_source',v_latest_source,
    'minimum_history_bars',50,
    'quality_gate',coalesce(v_qualitygate,'{}'::jsonb),
    'blockers',to_jsonb(v_blockers),
    'paper_ready',false,
    'orders_allowed',false,
    'paper_order_created',false,
    'live_order_created',false,
    'live_execution_allowed',false
  );
END;
$function$


REVOKE ALL ON FUNCTION public.luna_ingest_verified_market_batch(text,timestamp with time zone,text,boolean,jsonb)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.luna_ingest_verified_market_batch(text,timestamp with time zone,text,boolean,jsonb)
  TO service_role;

COMMENT ON FUNCTION public.luna_ingest_verified_market_batch(text,timestamp with time zone,text,boolean,jsonb) IS
  'Service-role-only verified market batch ingestion. Public, anon and authenticated RPC execution is revoked.';
