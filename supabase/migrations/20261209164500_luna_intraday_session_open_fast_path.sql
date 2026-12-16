-- LUNA: avoid serializing every market-data worker on the session advisory lock.
-- Normal intraday calls are read-only when the V1.5 paper session is already OPEN.
-- Keep the advisory lock and second read on the create/reopen path to preserve the
-- single-open-session invariant during the first request of a trading day.

CREATE OR REPLACE FUNCTION public.luna_ensure_intraday_session_open(
  p_trade_date date DEFAULT ((now() AT TIME ZONE 'Asia/Bangkok'::text))::date
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_now_local timestamp := now() at time zone 'Asia/Bangkok';
  v_time time := v_now_local::time;
  v_session public.luna_sessions%rowtype;
  v_reopened boolean := false;
  v_created boolean := false;
  v_closed_duplicate boolean := false;
  v_strategy constant text := 'luna-th1h-v1.5.0-qualitygate-research';
  v_initial_capital numeric;
BEGIN
  IF public.luna_is_set_trading_day(p_trade_date)
     AND extract(isodow FROM v_now_local)::int BETWEEN 1 AND 5
     AND v_time >= time '09:45'
     AND v_time < time '16:30' THEN

    -- Fast path: do not take the advisory lock just to read a session that is
    -- already OPEN. Concurrent workers can safely read this row under MVCC.
    SELECT s.*
      INTO v_session
    FROM public.luna_sessions s
    WHERE s.session_date = p_trade_date
      AND s.strategy_version = v_strategy
      AND s.status = 'OPEN'
    ORDER BY s.started_at DESC
    LIMIT 1;

    IF v_session.id IS NULL THEN
      -- The lock remains mandatory for creation/reopening. Recheck after acquiring
      -- it because another caller may have created or reopened the session first.
      PERFORM pg_advisory_xact_lock(
        hashtext('luna:intraday-session:' || p_trade_date::text || ':' || v_strategy)
      );

      SELECT s.*
        INTO v_session
      FROM public.luna_sessions s
      WHERE s.session_date = p_trade_date
        AND s.strategy_version = v_strategy
        AND s.status = 'OPEN'
      ORDER BY s.started_at DESC
      LIMIT 1;
    END IF;

    IF v_session.id IS NULL THEN
      SELECT s.*
        INTO v_session
      FROM public.luna_sessions s
      WHERE s.session_date = p_trade_date
        AND s.strategy_version = v_strategy
        AND s.status IN ('MARKET_CLOSED', 'CLOSED')
        AND (
          SELECT count(*)
          FROM public.luna_market_ticks t
          WHERE t.session_id = s.id
        ) > 0
      ORDER BY
        (SELECT count(*) FROM public.luna_market_ticks t WHERE t.session_id = s.id) DESC,
        s.started_at ASC
      LIMIT 1;

      IF v_session.id IS NOT NULL THEN
        UPDATE public.luna_sessions
        SET status = 'OPEN', ended_at = NULL
        WHERE id = v_session.id
          AND status IN ('MARKET_CLOSED', 'CLOSED');

        v_reopened := true;
      ELSE
        SELECT coalesce(
          (
            SELECT s.initial_capital
            FROM public.luna_sessions s
            WHERE s.strategy_version = v_strategy
              AND s.initial_capital IS NOT NULL
            ORDER BY s.session_date DESC, s.started_at DESC
            LIMIT 1
          ),
          30000
        )
        INTO v_initial_capital;

        INSERT INTO public.luna_sessions (
          session_date,
          mode,
          strategy_version,
          initial_capital,
          started_at,
          ended_at,
          status,
          runtime_owner
        )
        VALUES (
          p_trade_date,
          'paper',
          v_strategy,
          v_initial_capital,
          now(),
          NULL,
          'OPEN',
          NULL
        )
        RETURNING * INTO v_session;

        v_created := true;
      END IF;
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'trade_date', p_trade_date,
    'local_time', v_now_local,
    'reopened', v_reopened,
    'created', v_created,
    'closed_empty_duplicate', v_closed_duplicate,
    'session_id', v_session.id,
    'session_status', v_session.status,
    'strategy_version', coalesce(v_session.strategy_version, v_strategy),
    'initial_capital', coalesce(v_session.initial_capital, v_initial_capital),
    'tick_count', coalesce(
      (SELECT count(*) FROM public.luna_market_ticks t WHERE t.session_id = v_session.id),
      0
    )
  );
END;
$function$;
