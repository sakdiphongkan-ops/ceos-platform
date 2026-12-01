-- Make the v1.5 shadow engine and scheduler consume one authoritative quality gate.
-- The previous engine snapshot still counted candidates using EMA5/EMA20 + 1 bar
-- and a 20-bar minimum, which could report "no blockers" while v1.5 required
-- 50 verified TopTrader bars plus EMA8/20/50, momentum4/16 and ATR14.
-- This migration changes only observe/evidence computation; no orders or fills.

CREATE OR REPLACE FUNCTION public.luna_materialize_15m_qualitygate_v1(p_session_id uuid, p_bar_end timestamp with time zone)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_strategy constant text := 'luna-th1h-v1.5.0-qualitygate-research';
  v_feed_verified boolean := false;
  v_inserted integer := 0;
  v_buy integer := 0;
  v_sell integer := 0;
begin
  if p_session_id is null or p_bar_end is null then
    return jsonb_build_object(
      'ok', false,
      'status', 'MISSING_SESSION_OR_BAR',
      'orders_created', false,
      'paper_orders_created', false,
      'live_orders_created', false,
      'live_execution_allowed', false
    );
  end if;

  select exists (
    select 1
    from public.luna_shadow_15m_bars b
    join public.luna_verified_market_sources s
      on upper(s.source_code) = upper(b.source)
    where b.session_id = p_session_id
      and b.bar_end = p_bar_end
      and upper(b.source) = 'TOPTRADER_REALTIME'
      and b.verified_book_tick_count > 0
      and s.configured is true
      and s.enabled is true
      and s.execution_grade is true
      and s.book_grade is true
  )
  into v_feed_verified;

  with recursive ordered as (
    select
      b.symbol,
      b.bar_end,
      b.open,
      b.high,
      b.low,
      b.close,
      b.verified_book_tick_count,
      row_number() over(partition by b.symbol order by b.bar_end) as rn,
      count(*) over(partition by b.symbol) as bar_count,
      lag(b.close, 1) over(partition by b.symbol order by b.bar_end) as prev_close,
      lag(b.close, 4) over(partition by b.symbol order by b.bar_end) as prev_close_4,
      lag(b.close, 16) over(partition by b.symbol order by b.bar_end) as prev_close_16
    from public.luna_shadow_15m_bars b
    join public.luna_sessions s on s.id = b.session_id
    where b.bar_end <= p_bar_end
      and b.bar_end >= p_bar_end - interval '10 days'
      and s.session_date <= (p_bar_end at time zone 'Asia/Bangkok')::date
      and s.strategy_version = v_strategy
      and upper(b.source) = 'TOPTRADER_REALTIME'
      and b.verified_book_tick_count > 0
      and b.open > 0
      and b.high > 0
      and b.low > 0
      and b.close > 0
  ),
  ranges as (
    select
      o.*,
      greatest(
        o.high - o.low,
        abs(o.high - coalesce(o.prev_close, o.close)),
        abs(o.low - coalesce(o.prev_close, o.close))
      ) as true_range,
      case when o.prev_close is null or o.prev_close = 0
        then null else o.close / o.prev_close - 1 end as momentum_1,
      case when o.prev_close_4 is null or o.prev_close_4 = 0
        then null else o.close / o.prev_close_4 - 1 end as momentum_4,
      case when o.prev_close_16 is null or o.prev_close_16 = 0
        then null else o.close / o.prev_close_16 - 1 end as momentum_16
    from ordered o
  ),
  atr as (
    select
      r.*,
      avg(r.true_range) over(
        partition by r.symbol
        order by r.bar_end
        rows between 13 preceding and current row
      ) as atr14
    from ranges r
  ),
  ema as (
    select
      a.symbol,a.bar_end,a.open,a.high,a.low,a.close,
      a.verified_book_tick_count,a.rn,a.bar_count,
      a.momentum_1,a.momentum_4,a.momentum_16,a.atr14,
      round(a.close,8)::numeric as ema5,
      round(a.close,8)::numeric as ema8,
      round(a.close,8)::numeric as ema20,
      round(a.close,8)::numeric as ema50
    from atr a
    where a.rn = 1

    union all

    select
      n.symbol,n.bar_end,n.open,n.high,n.low,n.close,
      n.verified_book_tick_count,n.rn,n.bar_count,
      n.momentum_1,n.momentum_4,n.momentum_16,n.atr14,
      round(n.close * (2.0/6.0) + p.ema5 * (1.0-2.0/6.0),8)::numeric,
      round(n.close * (2.0/9.0) + p.ema8 * (1.0-2.0/9.0),8)::numeric,
      round(n.close * (2.0/21.0) + p.ema20 * (1.0-2.0/21.0),8)::numeric,
      round(n.close * (2.0/51.0) + p.ema50 * (1.0-2.0/51.0),8)::numeric
    from ema p
    join atr n
      on n.symbol = p.symbol
     and n.rn = p.rn + 1
  ),
  latest as (
    select distinct on (e.symbol)
      e.symbol,e.bar_end,e.close,e.ema5,e.ema8,e.ema20,e.ema50,
      e.momentum_1,e.momentum_4,e.momentum_16,
      e.atr14 / nullif(e.close,0) as atr14_pct,
      e.bar_count,
      (e.verified_book_tick_count > 0) as verified_book
    from ema e
    where e.bar_end = p_bar_end
    order by e.symbol,e.bar_end desc
  ),
  prepared as (
    select
      l.*,
      case
        when l.bar_count >= 50
          and l.atr14_pct > 0
          and l.close > l.ema50
          and l.ema8 > l.ema20
          and l.ema20 > l.ema50
          and l.momentum_4 > 0
          and l.momentum_16 > 0
          and l.momentum_4 <= 3.0 * l.atr14_pct
          then 'BUY_CANDIDATE'
        when l.bar_count >= 50
          and l.atr14_pct > 0
          and l.close < l.ema20
          and l.ema8 < l.ema20
          and l.momentum_4 < 0
          then 'SELL_CANDIDATE'
        else 'NO_ACTION'
      end as candidate_action,
      case
        when l.atr14_pct > 0
        then ((l.momentum_4 + l.momentum_16) / 2.0) / l.atr14_pct
        else null
      end as quality_score
    from latest l
  )
  insert into public.luna_shadow_15m_decisions(
    session_id,strategy_version,bar_end,symbol,close,
    ema5,ema20,momentum_1,bar_count,candidate_action,
    verified_book,feed_verified,execution_blocked,reason,
    ema8,ema50,momentum_4,momentum_16,atr14_pct,quality_score,formula_revision
  )
  select
    p_session_id,v_strategy,p.bar_end,p.symbol,p.close,
    p.ema5,p.ema20,p.momentum_1,p.bar_count,p.candidate_action,
    p.verified_book,v_feed_verified,
    not (p.verified_book and v_feed_verified),
    case
      when not v_feed_verified then 'OBSERVE_ONLY_NO_VERIFIED_SOURCE'
      when not p.verified_book then 'OBSERVE_ONLY_NO_VERIFIED_SYMBOL_BOOK'
      when p.candidate_action = 'BUY_CANDIDATE' then
        'QUALITY_TREND_UP; EMA8>EMA20>EMA50; MOM4='
          || round(p.momentum_4 * 100,3)::text
          || '%; MOM16=' || round(p.momentum_16 * 100,3)::text
          || '%; ATR14=' || round(p.atr14_pct * 100,3)::text || '%'
      else
        'QUALITY_TREND_BREAK; close<EMA20; EMA8<EMA20; MOM4<0'
    end,
    p.ema8,p.ema50,p.momentum_4,p.momentum_16,p.atr14_pct,p.quality_score,
    'QUALITYGATE_15M_V1'
  from prepared p
  where p.candidate_action <> 'NO_ACTION'
  on conflict(session_id,strategy_version,bar_end,symbol) do update set
    close = excluded.close,
    ema5 = excluded.ema5,
    ema8 = excluded.ema8,
    ema20 = excluded.ema20,
    ema50 = excluded.ema50,
    momentum_1 = excluded.momentum_1,
    momentum_4 = excluded.momentum_4,
    momentum_16 = excluded.momentum_16,
    atr14_pct = excluded.atr14_pct,
    quality_score = excluded.quality_score,
    bar_count = excluded.bar_count,
    candidate_action = excluded.candidate_action,
    verified_book = excluded.verified_book,
    feed_verified = excluded.feed_verified,
    execution_blocked = excluded.execution_blocked,
    reason = excluded.reason,
    formula_revision = excluded.formula_revision,
    created_at = now();

  get diagnostics v_inserted = row_count;

  select
    count(*) filter(where candidate_action='BUY_CANDIDATE'),
    count(*) filter(where candidate_action='SELL_CANDIDATE')
  into v_buy,v_sell
  from public.luna_shadow_15m_decisions
  where session_id=p_session_id
    and strategy_version=v_strategy
    and bar_end=p_bar_end;

  return jsonb_build_object(
    'ok',true,
    'status','OBSERVE_ONLY',
    'strategy_version',v_strategy,
    'bar_end',p_bar_end,
    'inserted',v_inserted,
    'buy_candidates',v_buy,
    'sell_candidates',v_sell,
    'orders_created',false,
    'paper_orders_created',false,
    'live_orders_created',false,
    'live_execution_allowed',false,
    'formula_revision','QUALITYGATE_15M_V1',
    'source_required','TOPTRADER_REALTIME',
    'history_lookback_days',10,
    'minimum_history_bars',50,
    'feed_verified',v_feed_verified,
    'paper_ready',false,
    'orders_allowed',false
  );
end;
$function$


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
  -- history AND a verified bar at this exact cutoff. A heartbeat or another
  -- provider's candle cannot satisfy this gate.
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
    v_bar_symbols := coalesce((v_engine->>'symbols_with_bars')::integer,0);
    v_qualitygate := coalesce(v_engine->'quality_gate','{}'::jsonb);
  END IF;

  RETURN jsonb_build_object(
    'ok',true,
    'status',CASE WHEN v_bar_symbols>0 THEN 'OBSERVE_QUALITY_GATE_EVALUATED' ELSE 'NO_VERIFIED_TRADE_BAR' END,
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

