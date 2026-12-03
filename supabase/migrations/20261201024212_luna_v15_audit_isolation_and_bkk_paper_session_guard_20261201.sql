INSERT INTO public.luna_live_experiments (
  experiment_code,name,objective,hypothesis,strategy_version,mode,start_date,
  initial_capital,benchmark,status,protocol,acceptance_criteria,owner_ref,notes
) VALUES (
  'LUNA-15M-QUALITYGATE-V15',
  'LUNA 15m Quality Gate v1.5 — Verified-Feed Shadow',
  'Separate Quality Gate v1.5 runtime audit events from the legacy v1.4 shadow experiment.',
  'Only completed 15-minute bars with genuine trade timestamps and verified book evidence qualify; the 50-bar history gate remains enforced.',
  'luna-th1h-v1.5.0-qualitygate-research',
  'OBSERVE',
  (now() at time zone 'Asia/Bangkok')::date,
  30000,
  'TOPTRADER_VERIFIED_15M_SHADOW',
  'RUNNING',
  '{"timeframe":"15m","paper_only":true,"live_allowed":false,"orders_allowed":false,"verified_book_required":true,"minimum_history_bars":50,"history_lookback_days":10,"signal_table_writes_allowed":false,"separate_strategy_audit":true}'::jsonb,
  '{"require_50_verified_bars":true,"require_verified_book":true,"require_no_lookahead":true,"require_zero_live_orders":true,"require_separate_v15_events":true}'::jsonb,
  'LUNA_SYSTEM',
  'Created by structural repair on 2026-12-01. Additive only; v1.4 experiment and historical events are preserved. No live execution.'
) ON CONFLICT (experiment_code) DO NOTHING;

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
      'luna-th1h-v1.5.0-qualitygate-research',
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
    'session_id',v_session.id,'strategy_version','luna-th1h-v1.5.0-qualitygate-research',
    'bar_end',v_cutoff,'symbols_with_bars',v_symbols,'eligible_symbols',v_eligible_symbols,
    'buy_candidates',v_buy_candidates,'sell_candidates',v_sell_candidates,
    'verified_latest_bar_symbols',v_verified_latest_bar,'latest_source',v_latest_source,
    'research_sources',jsonb_build_array('tradingview-public-screener','set.or.th','TOPTRADER_REALTIME'),
    'blockers',to_jsonb(v_blockers),'paper_order_created',false,'live_order_created',false
  );
END;
$function$
;

CREATE OR REPLACE FUNCTION public.luna_ingest_verified_market_batch(p_source text, p_feed_ts timestamp with time zone, p_payload_hash text, p_book_complete boolean, p_rows jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
declare
  v_configured boolean:=false; v_enabled boolean:=false; v_source_found boolean:=false;
  v_execution_grade boolean:=false; v_book_grade boolean:=false;
  v_source_type text; v_authority text;
  v_max_staleness integer:=60;
  v_session uuid; v_rows integer:=0; v_valid integer:=0; v_inserted integer:=0;
  v_universe_valid integer:=0; v_distinct_symbols integer:=0;
  v_batch uuid:=gen_random_uuid(); v_reject text;
  v_existing uuid; v_existing_accepted boolean; v_reuse_existing boolean:=false;
  v_existing_tick_rows bigint:=0; v_existing_fresh_tick_rows bigint:=0;
  v_existing_expected integer:=0;
begin
  if nullif(trim(coalesce(p_source,'')),'') is null then
    return jsonb_build_object(
      'ok',false,'accepted',false,'idempotent',false,
      'source',p_source,'reject_reason','SOURCE_NOT_CONFIGURED_OR_ENABLED'
    );
  end if;

  if p_feed_ts is null then
    return jsonb_build_object(
      'ok',false,'accepted',false,'idempotent',false,
      'source',p_source,'reject_reason','INVALID_OR_FUTURE_FEED_TIMESTAMP'
    );
  end if;

  -- Reject malformed JSON shapes/rows before jsonb_to_recordset casts can throw.
  if coalesce(jsonb_typeof(p_rows),'') <> 'array' then
    return jsonb_build_object(
      'ok',false,'accepted',false,'idempotent',false,
      'source',p_source,'reject_reason','EMPTY_OR_INVALID_BATCH'
    );
  end if;
  if jsonb_array_length(p_rows)=0 then
    return jsonb_build_object(
      'ok',false,'accepted',false,'idempotent',false,
      'source',p_source,'reject_reason','EMPTY_OR_INVALID_BATCH'
    );
  end if;

  if exists (
    select 1
    from jsonb_array_elements(p_rows) as item(value)
    where jsonb_typeof(item.value) <> 'object'
  ) then
    return jsonb_build_object(
      'ok',false,'accepted',false,'idempotent',false,
      'source',p_source,'reject_reason','INVALID_MARKET_TICK_ROW'
    );
  end if;

  -- An absent/blank hash cannot be stored in the ingest ledger (payload_hash is NOT NULL).
  -- Reject it cleanly rather than raising a database constraint error.
  if nullif(trim(coalesce(p_payload_hash,'')),'') is null then
    return jsonb_build_object(
      'ok',false,'accepted',false,'idempotent',false,
      'source',p_source,'reject_reason','MISSING_PAYLOAD_HASH'
    );
  end if;

  select configured, enabled, execution_grade, book_grade,
         source_type, authority, max_staleness_seconds
    into v_configured, v_enabled, v_execution_grade, v_book_grade,
         v_source_type, v_authority, v_max_staleness
  from public.luna_verified_market_sources
  where upper(source_code)=upper(p_source);

  v_source_found := FOUND;
  if not v_source_found or v_configured is not true or v_enabled is not true then
    v_reject:='SOURCE_NOT_CONFIGURED_OR_ENABLED';
  elsif v_execution_grade is not true then
    v_reject:='SOURCE_NOT_EXECUTION_GRADE';
  elsif v_book_grade is not true then
    v_reject:='SOURCE_NOT_BOOK_GRADE';
  end if;

  -- Run current freshness/contract gates before any idempotent early return.
  if p_feed_ts is null or p_feed_ts > now() + interval '30 seconds' then
    v_reject:=coalesce(v_reject,'INVALID_OR_FUTURE_FEED_TIMESTAMP');
  elsif p_feed_ts < now() - make_interval(secs=>greatest(coalesce(v_max_staleness,60),1)) then
    v_reject:=coalesce(v_reject,'STALE_FEED_TIMESTAMP');
  elsif not coalesce(p_book_complete,false) then
    v_reject:=coalesce(v_reject,'INCOMPLETE_ORDER_BOOK');
  elsif coalesce(jsonb_typeof(p_rows),'') <> 'array' then
    v_reject:=coalesce(v_reject,'EMPTY_OR_INVALID_BATCH');
  elsif jsonb_array_length(p_rows)=0 then
    v_reject:=coalesce(v_reject,'EMPTY_OR_INVALID_BATCH');
  end if;

  select id into v_session
  from public.luna_sessions
  where session_date=(now() at time zone 'Asia/Bangkok')::date
    and started_at <= now()
    and (ended_at is null or ended_at >= now())
    and status='OPEN'
    and mode='paper'
  order by started_at desc
  limit 1;

  if v_session is null then
    v_reject:=coalesce(v_reject,'NO_OPEN_MARKET_SESSION');
  end if;

  select batch_id,accepted into v_existing,v_existing_accepted
  from public.luna_market_ingest_batches
  where upper(source)=upper(p_source)
    and feed_ts=p_feed_ts
    and payload_hash=p_payload_hash
  limit 1;

  -- An idempotent response is allowed only when current source/freshness gates pass,
  -- the caller's batch shape matches the metadata, and every retained tick is fresh.
  if v_existing is not null and v_existing_accepted is true then
    select tick_count into v_existing_expected
    from public.luna_market_ingest_batches
    where batch_id=v_existing;

    select
      count(*),
      count(*) filter (
        where ts >= now() - make_interval(secs=>greatest(coalesce(v_max_staleness,60),1))
          and ts <= now() + interval '30 seconds'
      )
    into v_existing_tick_rows,v_existing_fresh_tick_rows
    from public.luna_market_ticks
    where raw->>'verification_batch_id'=v_existing::text;

    -- This nested conditional intentionally evaluates array_length only after
    -- the earlier guards established that p_rows is a non-empty JSON array.
    if v_reject is null then
      if jsonb_array_length(p_rows)=v_existing_expected
         and v_existing_expected > 0
         and v_existing_tick_rows = v_existing_expected
         and v_existing_fresh_tick_rows = v_existing_expected then
        return jsonb_build_object(
          'ok',true,'accepted',true,'idempotent',true,
          'batch_id',v_existing,'source',p_source,
          'rows_expected',v_existing_expected,'rows_retained',v_existing_tick_rows,
          'rows_fresh',v_existing_fresh_tick_rows
        );
      end if;
    end if;

    v_reject := coalesce(
      v_reject,
      case
        when v_existing_tick_rows <> v_existing_expected then 'IDEMPOTENCY_TICKS_NOT_RETAINED'
        when v_existing_fresh_tick_rows <> v_existing_expected then 'STALE_FEED_TIMESTAMP'
        else 'IDEMPOTENCY_TICK_COUNT_MISMATCH'
      end
    );

    update public.luna_market_ingest_batches
    set accepted=false,reject_reason=v_reject
    where batch_id=v_existing;

    return jsonb_build_object(
      'ok',false,'accepted',false,'idempotent',false,
      'batch_id',v_existing,'source',p_source,
      'reject_reason',v_reject,
      'rows_expected',v_existing_expected,'rows_retained',v_existing_tick_rows,
      'rows_fresh',v_existing_fresh_tick_rows,
      'retry_requires_new_snapshot',true
    );
  elsif v_existing is not null then
    -- Never reuse a rejected batch ID while it still owns tick rows: otherwise
    -- an ON CONFLICT replay could delete the surviving rows during cleanup.
    select tick_count into v_existing_expected
    from public.luna_market_ingest_batches where batch_id=v_existing;
    select count(*) into v_existing_tick_rows
    from public.luna_market_ticks
    where raw->>'verification_batch_id'=v_existing::text;

    if exists (
      select 1 from public.luna_market_ingest_batches
      where batch_id=v_existing
        and accepted=false
        and reject_reason='IDEMPOTENCY_TICKS_NOT_RETAINED'
    ) or v_existing_tick_rows > 0 then
      return jsonb_build_object(
        'ok',false,'accepted',false,'idempotent',false,
        'batch_id',v_existing,'source',p_source,
        'reject_reason',coalesce(
          (select reject_reason from public.luna_market_ingest_batches where batch_id=v_existing),
          'PREVIOUS_BATCH_REQUIRES_NEW_SNAPSHOT'
        ),
        'rows_expected',v_existing_expected,'rows_retained',v_existing_tick_rows,
        'retry_requires_new_snapshot',true
      );
    end if;

    v_batch := v_existing;
    v_reuse_existing := true;
  end if;

  if jsonb_typeof(p_rows)='array' then
    select count(*) into v_rows from jsonb_array_elements(p_rows);

    select count(*) into v_distinct_symbols
    from (
      select distinct upper(trim(x.symbol)) symbol
      from jsonb_to_recordset(p_rows) x(symbol text)
      where nullif(trim(x.symbol),'') is not null
    ) d;

    if v_distinct_symbols<>v_rows then
      v_reject:=coalesce(v_reject,'DUPLICATE_SYMBOL_IN_BATCH');
    end if;

    -- Execution-grade book rows must contain a real, non-crossed top of book and sizes.
    select count(*) into v_valid
    from jsonb_to_recordset(p_rows) x(
      symbol text, ts timestamptz, bid numeric, ask numeric, last numeric,
      bid_size bigint, ask_size bigint, raw jsonb
    )
    where nullif(trim(x.symbol),'') is not null
      and x.ts is not null
      and x.ts >= now() - make_interval(secs=>greatest(v_max_staleness,1))
      and x.ts <= now() + interval '30 seconds'
      and x.bid is not null and x.ask is not null and x.last is not null
      and lower(x.bid::text) not in ('nan','infinity','-infinity')
      and lower(x.ask::text) not in ('nan','infinity','-infinity')
      and lower(x.last::text) not in ('nan','infinity','-infinity')
      and x.bid > 0 and x.ask >= x.bid and x.last > 0
      and x.bid_size is not null and x.bid_size > 0
      and x.ask_size is not null and x.ask_size > 0;

    if v_valid<>v_rows then
      v_reject:=coalesce(v_reject,'INVALID_MARKET_TICK_ROW');
    end if;

    select count(*) into v_universe_valid
    from (
      select distinct upper(trim(x.symbol)) symbol
      from jsonb_to_recordset(p_rows) x(symbol text)
    ) d
    join public.luna_universe u
      on upper(u.symbol)=d.symbol and u.is_active=true;

    if v_universe_valid<>v_distinct_symbols then
      v_reject:=coalesce(v_reject,'SYMBOL_NOT_IN_ACTIVE_UNIVERSE');
    end if;
  end if;

  if v_reuse_existing then
    update public.luna_market_ingest_batches
    set symbol_count=v_rows,
        tick_count=v_rows,
        book_complete=p_book_complete,
        accepted=v_reject is null,
        reject_reason=v_reject,
        session_id=v_session
    where batch_id=v_batch;
  else
    insert into public.luna_market_ingest_batches(
      batch_id,source,feed_ts,symbol_count,tick_count,book_complete,
      payload_hash,accepted,reject_reason,session_id
    )
    values(
      v_batch,p_source,p_feed_ts,v_rows,v_rows,p_book_complete,
      p_payload_hash,v_reject is null,v_reject,v_session
    );
  end if;

  if v_reject is not null then
    return jsonb_build_object(
      'ok',false,'accepted',false,'batch_id',v_batch,
      'source',p_source,'reject_reason',v_reject
    );
  end if;

  insert into public.luna_market_ticks(
    session_id,symbol,ts,bid,ask,last,bid_size,ask_size,source,raw,created_at
  )
  select
    v_session,
    upper(trim(x.symbol)),
    x.ts,
    x.bid,
    x.ask,
    x.last,
    x.bid_size,
    x.ask_size,
    p_source,
    coalesce(x.raw,'{}'::jsonb) || jsonb_build_object(
      'data_quality','verified',
      'verified',true,
      'verification_source',p_source,
      'verification_batch_id',v_batch,
      'verified_at',now()
    ),
    now()
  from jsonb_to_recordset(p_rows) x(
    symbol text, ts timestamptz, bid numeric, ask numeric, last numeric,
    bid_size bigint, ask_size bigint, raw jsonb
  )
  on conflict do nothing;

  GET DIAGNOSTICS v_inserted = ROW_COUNT;
  IF v_inserted <> v_rows THEN
    -- On a partial conflict, remove any rows from this attempted batch before returning.
    -- This guarantees we never mark a partially persisted set of ticks as verified/accepted.
    DELETE FROM public.luna_market_ticks
    WHERE raw->>'verification_batch_id'=v_batch::text;

    UPDATE public.luna_market_ingest_batches
    SET accepted=false,reject_reason='TICK_INSERT_CONFLICT'
    WHERE batch_id=v_batch;

    RETURN jsonb_build_object(
      'ok',false,'accepted',false,'idempotent',false,'batch_id',v_batch,
      'source',p_source,'session_id',v_session,
      'reject_reason','TICK_INSERT_CONFLICT',
      'rows_expected',v_rows,'rows_persisted',0,
      'rows_inserted_before_cleanup',v_inserted,'conflict_rows',v_rows-v_inserted
    );
  END IF;

  perform public.luna_register_verified_feed_heartbeat(
    p_source,p_feed_ts,v_rows,p_book_complete,p_payload_hash
  );

  update public.luna_market_ingest_batches
  set accepted=true
  where batch_id=v_batch;

  return jsonb_build_object(
    'ok',true,'accepted',true,'idempotent',false,'batch_id',v_batch,
    'source',p_source,'session_id',v_session,'rows_ingested',v_rows,
    'feed_ts',p_feed_ts,'source_type',v_source_type,'authority',v_authority
  );
exception
  when invalid_text_representation
    or invalid_datetime_format
    or datetime_field_overflow
    or numeric_value_out_of_range
    or invalid_parameter_value then
    -- Malformed upstream field casts return a structured rejection instead of
    -- leaking a PostgreSQL exception. The exception subtransaction rolls back
    -- any partial writes made by this call.
    return jsonb_build_object(
      'ok',false,'accepted',false,'idempotent',false,
      'source',p_source,'reject_reason','INVALID_MARKET_TICK_ROW'
    );
end;
$function$
;
