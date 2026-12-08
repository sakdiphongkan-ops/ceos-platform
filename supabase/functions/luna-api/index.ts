import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import { createSupabaseContext } from "npm:@supabase/server@1";
import { createFetchTimeoutAbortReason, describeSourceFailure, resolveRuntimeStatus, resolveServiceKey } from "./runtime-status.mjs";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SECRET_KEYS = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}");
const SERVICE_KEY = resolveServiceKey(Deno.env.get("SUPABASE_SERVICE_ROLE_KEY"), SECRET_KEYS.default);

const STRATEGY = "luna-th1h-v1.5.0-qualitygate-research";
const PAPER_EXPERIMENT = "LUNA-PAPER-LIVE-15M-V15-PILOT";
const LEGACY_EXPERIMENT = "LUNA-PAPER-LIVE-15M-VERIFIED";
const DB_TIMEOUT_MS = 7000;
const EXTERNAL_TIMEOUT_MS = 2200;
const CACHE_TTL_MS = 5000;
const STALE_MAX_MS = 60000;

const json = (body: unknown, status = 200, extraHeaders: Record<string,string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET,OPTIONS",
      "Access-Control-Allow-Headers": "authorization,apikey,content-type,x-luna-agent",
      "Vary": "Origin",
      "X-LUNA-API": "runtime-v121-toptrader-answer-parser",
      "X-Content-Type-Options": "nosniff",
      ...extraHeaders
    }
  });

const fetchWithTimeout = async (input: RequestInfo | URL, init: RequestInit = {}, timeoutMs = DB_TIMEOUT_MS) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(createFetchTimeoutAbortReason()), timeoutMs);
  try {
    // Keep the abort timer active until the complete response body has been received.
    // Previously the timer was cleared as soon as headers arrived, so a stalled body
    // could hold the whole dashboard request open beyond the Vercel proxy timeout.
    const response = await fetch(input, { ...init, signal: controller.signal });
    const noBody = [204, 205, 304].includes(response.status);
    const body = noBody ? null : await response.arrayBuffer();
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers
    });
  } finally {
    clearTimeout(timer);
  }
};

const supabase = createClient(SUPABASE_URL, SERVICE_KEY, {
  global: { fetch: (input, init) => fetchWithTimeout(input, init, DB_TIMEOUT_MS) }
});

type FeedCache = { at: number; body: any };
let cache: FeedCache | null = null;
let inFlight: Promise<any> | null = null;

// The shadow and persisted P&L views change much less frequently than live market state.
// Cache per isolate and coalesce concurrent requests to avoid duplicate database work.
const SLOW_VIEW_CACHE_TTL_MS = 180_000;
let profitHistoryCache: FeedCache | null = null;
let profitHistoryInFlight: Promise<any> | null = null;
let qualityShadowCache: FeedCache | null = null;
let qualityShadowInFlight: Promise<any> | null = null;

let indexCache: { expiresAt: number; payload: any } | null = null;
let indexInFlight: Promise<any> | null = null;

let topTraderCache: { expiresAt: number; payload: any } | null = null;
let topTraderInFlight: Promise<any> | null = null;

const num = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

const bkkDate = () =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Bangkok" }).format(new Date());

const marketOpen = () => {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Bangkok",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(new Date());
  const get = (t: string) => parts.find((x) => x.type === t)?.value ?? "";
  const dow = get("weekday");
  const minutes = Number(get("hour")) * 60 + Number(get("minute"));
  return ["Mon","Tue","Wed","Thu","Fri"].includes(dow) &&
    ((minutes >= 600 && minutes < 750) || (minutes >= 870 && minutes < 990));
};

const fetchTopTrader = async () => {
  const now = Date.now();
  if (topTraderCache && topTraderCache.expiresAt > now) return topTraderCache.payload;
  if (topTraderInFlight) return topTraderInFlight;

  topTraderInFlight = (async () => {
    try {
      const r = await fetchWithTimeout(
        "https://api.toptrader.co.th/v1/market/tick?symbol=PTT%2CADVANC%2CAOT%2CCPALL%2CKBANK%2CSCB%2CBDMS%2CGULF%2CDELTA%2CBBL",
        { headers: { accept: "application/json", "user-agent": "LUNA-TH1H/1.0" } },
        EXTERNAL_TIMEOUT_MS
      );
      if (!r.ok) return { ok: false, quotes: [], source: "TOPTRADER_PUBLIC_REST" };
      const raw = await r.json();
      const rows = Array.isArray(raw) ? raw
        : Array.isArray(raw?.answer) ? raw.answer
        : Array.isArray(raw?.data) ? raw.data
        : Array.isArray(raw?.result) ? raw.result
        : Array.isArray(raw?.results) ? raw.results
        : Array.isArray(raw?.items) ? raw.items : [];
      const toIsoTs = (value: unknown) => {
        const n = Number(value);
        if (Number.isFinite(n) && n > 0) {
          const ms = n > 1e12 ? n : n * 1000;
          return new Date(ms).toISOString();
        }
        if (typeof value === "string" && value.includes("T")) return value;
        return null;
      };
      const quotes = rows.map((x: any) => ({
        symbol: String(x?.symbol ?? "").toUpperCase(),
        last: num(x?.last),
        bid: num(x?.bid),
        ask: num(x?.ask),
        bid_size: num(x?.bid_volume ?? x?.bid_size),
        ask_size: num(x?.ask_volume ?? x?.ask_size),
        source_ts: toIsoTs(x?.datetime)
      })).filter((x: any) => x.symbol && Number.isFinite(x.last) && x.last > 0);
      const latest_ts = quotes.map((x: any) => x.source_ts).filter(Boolean).sort().at(-1) ?? null;
      const payload = {
        ok: true,
        source: "TOPTRADER_PUBLIC_REST",
        execution_grade: false,
        display_grade: true,
        public_fallback: true,
        latest_ts,
        quotes,
        quote_count: quotes.length,
        fetched_at: new Date().toISOString()
      };
      topTraderCache = { expiresAt: Date.now() + 3000, payload };
      return payload;
    } catch (e) {
      return {
        ok: false,
        quotes: [],
        source: "TOPTRADER_PUBLIC_REST",
        reason: e instanceof Error ? e.message : String(e)
      };
    } finally {
      topTraderInFlight = null;
    }
  })();

  return topTraderInFlight;
};

const fetchYahooIndex = async () => {
  try {
    const r = await fetchWithTimeout(
      "https://query1.finance.yahoo.com/v8/finance/chart/%5ESET.BK?interval=15m&range=1d",
      { headers: { accept: "application/json", "user-agent": "LUNA-Mission-Control/1.0" } },
      EXTERNAL_TIMEOUT_MS
    );
    if (!r.ok) return { ok: false, source: "YAHOO_FINANCE" };
    const raw = await r.json();
    const chart = raw?.chart?.result?.[0];
    const timestamps = Array.isArray(chart?.timestamp) ? chart.timestamp : [];
    const q = chart?.indicators?.quote?.[0] ?? {};
    const candles = timestamps.map((t: number, i: number) => ({
      ts: new Date(Number(t) * 1000).toISOString(),
      open: num(q?.open?.[i]),
      high: num(q?.high?.[i]),
      low: num(q?.low?.[i]),
      close: num(q?.close?.[i])
    })).filter((x: any) => {
      const o = Number(x.open), h = Number(x.high), l = Number(x.low), c = Number(x.close);
      return x.ts && Number.isFinite(o) && Number.isFinite(h) &&
        Number.isFinite(l) && Number.isFinite(c) &&
        o > 0 && h > 0 && l > 0 && c > 0 &&
        h >= Math.max(o, c) && l <= Math.min(o, c);
    });
    const meta = chart?.meta ?? {};
    const last = num(meta?.regularMarketPrice);
    const prior = num(meta?.previousClose) ?? num(meta?.chartPreviousClose);
    const change = last != null && prior != null ? last - prior : null;
    const percent_change = change != null && prior ? (change / prior) * 100 : null;
    return {
      ok: true,
      source: "YAHOO_FINANCE",
      execution_grade: false,
      display_grade: true,
      delayed_minutes: 15,
      symbol: "SET",
      prior,
      last,
      change,
      percent_change,
      latest_ts: num(meta?.regularMarketTime) !== null ? new Date(Number(meta.regularMarketTime) * 1000).toISOString() : (candles.at(-1)?.ts ?? null),
      quotations: candles.slice(-240),
      candles: candles.slice(-80),
      fetched_at: new Date().toISOString()
    };
  } catch {
    return { ok: false, source: "YAHOO_FINANCE" };
  }
};

const fetchSetIndex = async () => {
  // Display-only market index uses the same Yahoo Finance 15m series as /api/set_overview.
  // Do not fall back to a different provider: if canonical display data is unavailable, fail closed.
  const now = Date.now();
  const ttl = marketOpen() ? 15000 : 60000;
  if (indexCache && indexCache.expiresAt > now) return indexCache.payload;
  if (indexInFlight) return indexInFlight;

  indexInFlight = (async () => {
    const canonical = await fetchYahooIndex();
    if (canonical.ok) indexCache = { expiresAt: Date.now() + ttl, payload: canonical };
    return canonical;
  })().finally(() => {
    indexInFlight = null;
  });

  return indexInFlight;
};

const publicRate = new Map<string, { at: number; count: number }>();
const allowRequest = (req: Request) => {
  const ip = req.headers.get("cf-connecting-ip") ?? req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "unknown";
  const now = Date.now();
  const current = publicRate.get(ip);
  if (!current || now - current.at >= 60000) {
    publicRate.set(ip, { at: now, count: 1 });
    return true;
  }
  current.count += 1;
  return current.count <= 60;
};

const AUTH_REQUIRED_VIEWS = new Set([
  "dashboard",
  "feed",
  "runtime_status",
  "shadow_status",
  "latest_control",
  "profit_history",
  "quality_shadow",
  "exit_reviews",
  "storage_status",
]);

async function authorizePrivateView(req: Request): Promise<Response | null> {
  // New Supabase API keys are opaque; keep verify_jwt=false and validate the
  // caller's actual Auth session JWT with the supported Supabase server SDK.
  const { data: context, error: authError } = await createSupabaseContext(req, { auth: "user" });
  const userId = context?.userClaims?.sub;

  if (authError || typeof userId !== "string" || !userId) {
    return json({ ok: false, error: { message: "AUTHENTICATION_REQUIRED" } }, 401);
  }

  // The current dashboard is a single shared workspace, not a multi-tenant
  // portfolio yet. Fail closed if multiple active customers appear until every
  // data query has customer_id scoping.
  const { data: activeCustomers, error: activeCustomersError } = await supabase
    .from("luna_customers")
    .select("id")
    .eq("status", "ACTIVE")
    .limit(2);

  if (activeCustomersError) {
    console.error("LUNA private API workspace lookup failed", activeCustomersError.message);
    return json({ ok: false, error: { message: "AUTHORIZATION_CHECK_UNAVAILABLE" } }, 503);
  }

  if (!Array.isArray(activeCustomers) || activeCustomers.length !== 1) {
    return json({ ok: false, error: { message: "LUNA_WORKSPACE_SCOPE_NOT_CONFIGURED" } }, 403);
  }

  // The dashboard contains one shared portfolio. Only the active workspace
  // owner/admin may read it; a valid login alone is not sufficient.
  const { data: membership, error: membershipError } = await supabase
    .from("luna_customer_memberships")
    .select("customer_id,role")
    .eq("user_id", userId)
    .eq("customer_id", activeCustomers[0].id)
    .eq("status", "ACTIVE")
    .in("role", ["owner", "admin"])
    .limit(1)
    .maybeSingle();

  if (membershipError) {
    console.error("LUNA private API membership lookup failed", membershipError.message);
    return json({ ok: false, error: { message: "AUTHORIZATION_CHECK_UNAVAILABLE" } }, 503);
  }

  if (!membership?.customer_id) {
    return json({ ok: false, error: { message: "LUNA_ACCOUNT_NOT_AUTHORIZED" } }, 403);
  }

  return null;
}

function isTransientCoverageError(error: any) {
  const status = Number(error?.status ?? error?.statusCode ?? error?.context?.status);
  if ([408, 429, 500, 502, 503, 504].includes(status)) return true;
  const message = String(error?.message ?? error ?? "");
  return /\\b(502|503|504)\\b|gateway|temporar|timed?\\s*out|fetch failed|connection reset|network error|upstream/i.test(message);
}

const coverageRetryDelay = (ms: number) =>
  new Promise((resolve) => setTimeout(resolve, ms));

async function queryCoverageWithRetry(makeQuery: () => any) {
  let lastError: any = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const result = await makeQuery();
      if (!result?.error) return result;
      lastError = result.error;
      if (attempt >= 2 || !isTransientCoverageError(lastError)) return result;
    } catch (error) {
      lastError = error;
      if (attempt >= 2 || !isTransientCoverageError(lastError)) throw error;
    }
    await coverageRetryDelay(attempt === 0 ? 180 : 420);
  }
  return { data: null, count: 0, error: lastError ?? { message: "COVERAGE_QUERY_RETRY_EXHAUSTED" } };
}

async function buildUniverseView(searchParams: URLSearchParams) {
  const validStatuses = new Set([
    "FRESH_VERIFIED_BOOK",
    "FRESH_OBSERVATION_ONLY",
    "FRESH_REST_SNAPSHOT_ONLY",
    "STALE_VERIFIED_TICK",
    "HISTORICAL_BAR_ONLY",
    "NO_PRICE_DATA"
  ]);
  const search = String(searchParams.get("search") ?? "")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9._&-]/g, "")
    .slice(0, 20);
  const requestedMarket = String(searchParams.get("market") ?? "ALL").toUpperCase();
  const market = requestedMarket === "SET" || requestedMarket === "MAI" ? requestedMarket : "ALL";
  const rawStatus = String(searchParams.get("status") ?? "").toUpperCase();
  const status = validStatuses.has(rawStatus) ? rawStatus : "";
  const requestedLimit = Number(searchParams.get("page_size") ?? 50);
  const pageSize = Number.isFinite(requestedLimit) ? Math.min(100, Math.max(1, Math.floor(requestedLimit))) : 50;
  const requestedOffset = Number(searchParams.get("offset") ?? 0);
  const offset = Number.isFinite(requestedOffset) ? Math.min(20000, Math.max(0, Math.floor(requestedOffset))) : 0;

  const fetchRows = () => {
    let query: any = supabase
      .from("luna_universe_coverage_v1")
      .select("symbol,market,coverage_status,display_price,display_price_ts,display_price_basis,verified_bid,verified_ask,verified_quote_ts,verified_quote_source,paper_book_ready", { count: "exact" })
      .eq("is_active", true);
    if (search) query = query.ilike("symbol", "%" + search + "%");
    if (market === "SET") query = query.eq("market", "SET");
    if (market === "MAI") query = query.ilike("market", "mai");
    if (status) query = query.eq("coverage_status", status);
    return query
      .order("market", { ascending: true })
      .order("symbol", { ascending: true })
      .range(offset, offset + pageSize - 1)
      .retry(false);
  };

  const fetchSummary = () => supabase
    .from("luna_universe_coverage_summary_v1")
    .select("market,active_symbols,fresh_verified_book_symbols,fresh_observation_only_symbols,stale_verified_tick_symbols,historical_bar_only_symbols,no_price_data_symbols,total_symbols,measured_at")
    .order("market", { ascending: true })
    .retry(false);

  // Keep row results and summary independent: a transient summary outage must not
  // discard valid symbol rows, and a transient rows outage gets bounded retries.
  const [rowsSettled, summarySettled] = await Promise.allSettled([
    queryCoverageWithRetry(fetchRows),
    queryCoverageWithRetry(fetchSummary)
  ]);
  const rowsResult: any = rowsSettled.status === "fulfilled"
    ? rowsSettled.value
    : { data: null, count: 0, error: rowsSettled.reason };
  const summaryResult: any = summarySettled.status === "fulfilled"
    ? summarySettled.value
    : { data: null, error: summarySettled.reason };

  if (rowsResult.error) {
    return {
      ok: false,
      public_safe: true,
      partial_data: true,
      generated_at: new Date().toISOString(),
      view: "universe",
      error: { message: "UNIVERSE_COVERAGE_UNAVAILABLE" },
      universe_status: [],
      page: { offset, limit: pageSize, total: 0, page: 1, pages: 1 },
      universe_coverage: { active_universe: 0, active_set: 0, active_mai: 0 }
    };
  }

  const summaryRows = summaryResult.data ?? [];
  const all = summaryRows.find((row: any) => String(row.market).toUpperCase() === "ALL") ?? {};
  const set = summaryRows.find((row: any) => String(row.market).toUpperCase() === "SET") ?? {};
  const mai = summaryRows.find((row: any) => String(row.market).toUpperCase() === "MAI") ?? {};
  const total = Number(rowsResult.count ?? 0);
  const summaryFailed = Boolean(summaryResult.error);

  return {
    ok: true,
    public_safe: true,
    partial_data: summaryFailed,
    generated_at: new Date().toISOString(),
    view: "universe",
    page: {
      offset,
      limit: pageSize,
      total,
      page: Math.floor(offset / pageSize) + 1,
      pages: Math.max(1, Math.ceil(total / pageSize))
    },
    universe_coverage: {
      active_universe: Number(all.active_symbols ?? 0),
      active_set: Number(set.active_symbols ?? 0),
      active_mai: Number(mai.active_symbols ?? 0),
      fresh_verified_book_symbols: Number(all.fresh_verified_book_symbols ?? 0),
      fresh_observation_only_symbols: Number(all.fresh_observation_only_symbols ?? 0),
      stale_verified_tick_symbols: Number(all.stale_verified_tick_symbols ?? 0),
      historical_bar_only_symbols: Number(all.historical_bar_only_symbols ?? 0),
      no_price_data_symbols: Number(all.no_price_data_symbols ?? 0),
      measured_at: all.measured_at ?? null
    },
    universe_status: rowsResult.data ?? [],
    errors: summaryFailed ? [{ message: "COVERAGE_SUMMARY_UNAVAILABLE", code: "universe_coverage_summary" }] : []
  };
}

async function buildFeed() {
  const targetDate = bkkDate();

  const [
    sessionResult,
    controlResult,
    fastResult,
    signalResult,
    snapshotResult,
    paperRuntimeResult,
    paperOrdersResult,
    paperPositionsResult,
    universeResult,
    indexResult,
    topTraderResult,
    decisionResult,
    barResult,
    equitySnapshotResult,
    strategyReadinessResult
  ] = await Promise.allSettled([
    supabase
      .from("luna_sessions")
      .select("id,session_date,mode,strategy_version,status,initial_capital,started_at,ended_at")
      .eq("strategy_version", STRATEGY)
      .eq("session_date", targetDate)
      .eq("status", "OPEN")
      .order("started_at", { ascending: false })
      .limit(1)
      .retry(false),
    supabase
      .from("luna_execution_controls")
      .select("execution_mode,armed,kill_switch,max_daily_loss,max_daily_turnover,max_order_notional,max_orders_per_minute,updated_at,updated_by")
      .eq("id", true)
      .maybeSingle()
      .retry(false),
    supabase
      .from("luna_fast_live_state")
      .select("symbol,current_price,last_quote_ts,source,score")
      .eq("strategy_version", STRATEGY)
      .eq("as_of_date", targetDate)
      .not("current_price", "is", null)
      .order("last_quote_ts", { ascending: false })
      .limit(1000)
      .retry(false),
    supabase
      .from("luna_signals")
      .select("id,session_id,symbol,ts,action,strategy_version,created_at")
      .eq("strategy_version", STRATEGY)
      .order("ts", { ascending: false })
      .limit(40)
      .retry(false),
    supabase
      .from("luna_portfolio_snapshots")
      .select("id,session_id,ts,cash,market_value,gross_exposure,realized_pnl,unrealized_pnl,fees")
      .order("ts", { ascending: false })
      .limit(24)
      .retry(false),
    supabase
      .from("luna_paper_live_runtime")
      .select("experiment_code,strategy_version,session_id,initial_capital,cash,reserved_cash,realized_pnl,fees,peak_equity,last_signal_bar_end,last_heartbeat,status,paper_only,fill_model,started_at,updated_at")
      .eq("experiment_code", PAPER_EXPERIMENT)
      .eq("strategy_version", STRATEGY)
      .order("updated_at", { ascending: false })
      .limit(1)
      .retry(false),
    supabase
      .from("luna_paper_live_orders")
      .select("id,experiment_code,strategy_version,session_id,signal_bar_end,fill_bar_end,symbol,side,order_type,qty_requested,qty_filled,status,reference_price,fill_price,gross_notional,estimated_fee,estimated_slippage,total_cost,reserved_cash,confidence,reason,created_at,filled_at,updated_at,execution_quote_ts", { count: "exact" })
      .eq("experiment_code", PAPER_EXPERIMENT)
      .eq("strategy_version", STRATEGY)
      .order("created_at", { ascending: false })
      .limit(50)
      .retry(false),
    supabase
      .from("luna_paper_live_positions")
      .select("experiment_code,symbol,qty,avg_price,cost_basis,realized_pnl,updated_at")
      .eq("experiment_code", PAPER_EXPERIMENT)
      .order("updated_at", { ascending: false })
      .limit(1000)
      .retry(false),
    supabase
      .from("luna_universe")
      .select("symbol,market")
      .eq("is_active", true)
      .limit(1000)
      .retry(false),
    fetchSetIndex(),
    fetchTopTrader(),
    supabase
      .from("luna_shadow_15m_decisions")
      .select("session_id,symbol,bar_end,candidate_action,ema8,ema20,ema50,momentum_4,momentum_16,atr14_pct,quality_score,bar_count,feed_verified,verified_book,execution_blocked,reason", { count: "exact" })
      .eq("strategy_version", STRATEGY)
      .order("bar_end", { ascending: false })
      .limit(1000)
      .retry(false),
    supabase
      .from("luna_shadow_15m_bars")
      .select("session_id,symbol,bar_end,bar_start,source,tick_count,verified_book_tick_count,completed_at")
      .eq("source", "TOPTRADER_REALTIME")
      .order("bar_end", { ascending: false })
      .limit(1000)
      .retry(false),
    supabase
      .from("luna_paper_equity_snapshots")
      .select("ts,cash,market_value,equity,realized_pnl,unrealized_pnl,fees,drawdown_thb,drawdown_pct")
      .eq("experiment_code", PAPER_EXPERIMENT)
      .eq("strategy_version", STRATEGY)
      .order("ts", { ascending: false })
      .limit(24)
      .retry(false),
    supabase.rpc("luna_get_15m_shadow_readiness", { p_strategy_version: STRATEGY })
  ]);

  const session = sessionResult.status === "fulfilled" ? (sessionResult.value.data?.[0] ?? null) : null;
  const control = controlResult.status === "fulfilled" ? (controlResult.value.data ?? null) : null;
  const fast = fastResult.status === "fulfilled" ? (fastResult.value.data ?? []) : [];
  const rawSignals = signalResult.status === "fulfilled" ? (signalResult.value.data ?? []) : [];
  const rawSnapshots = snapshotResult.status === "fulfilled" ? (snapshotResult.value.data ?? []) : [];
  const paperRuntime = paperRuntimeResult.status === "fulfilled" ? (paperRuntimeResult.value.data?.[0] ?? null) : null;
  const rawPaperOrders = paperOrdersResult.status === "fulfilled" ? (paperOrdersResult.value.data ?? []) : [];
  const rawPaperPositions = paperPositionsResult.status === "fulfilled" ? (paperPositionsResult.value.data ?? []) : [];
  const activeUniverse = universeResult.status === "fulfilled" ? (universeResult.value.data ?? []) : [];
  const activeUniverseSymbols = new Set(activeUniverse.map((x: any) => String(x.symbol ?? "").toUpperCase()));
  const rawDecisions = decisionResult.status === "fulfilled" ? (decisionResult.value.data ?? []) : [];
  const rawBars = barResult.status === "fulfilled" && session
    ? (barResult.value.data ?? []).filter((row: any) => row.session_id === session.id)
    : [];
  const strategyReadiness = strategyReadinessResult.status === "fulfilled"
    ? (strategyReadinessResult.value.data ?? null)
    : null;
  const rawEquitySnapshots = equitySnapshotResult.status === "fulfilled" ? (equitySnapshotResult.value.data ?? []) : [];

  // Readiness uses only real-time ticks for this exact paper-live runtime session.
  // REST display observations, other sessions, and future-dated ticks never count.
  const verifiedWindowEnd = new Date();
  const verifiedWindowStart = new Date(verifiedWindowEnd.getTime() - 60000);
  let verifiedBookResult: any = { status: "fulfilled", value: { data: [], error: null } };
  if (paperRuntime?.session_id) {
    try {
      const query = await supabase
        .from("luna_market_ticks")
        .select("session_id,symbol,ts,bid,ask,last,bid_size,ask_size,source,raw")
        .eq("session_id", paperRuntime.session_id)
        .eq("source", "TOPTRADER_REALTIME")
        .gt("ts", verifiedWindowStart.toISOString())
        .lte("ts", verifiedWindowEnd.toISOString())
        .order("ts", { ascending: false })
        .limit(1000)
        .retry(false);
      verifiedBookResult = { status: "fulfilled", value: query };
    } catch (error) {
      verifiedBookResult = { status: "rejected", reason: error };
    }
  }
  const rawVerifiedBookTicks = verifiedBookResult.status === "fulfilled"
    ? (verifiedBookResult.value.data ?? [])
    : [];
  const verifiedBySymbol = new Map<string, any>();
  for (const tick of rawVerifiedBookTicks) {
    const symbol = String(tick.symbol ?? "").toUpperCase();
    const ts = Date.parse(tick.ts ?? "");
    const bid = num(tick.bid), ask = num(tick.ask), last = num(tick.last);
    const bidSize = num(tick.bid_size), askSize = num(tick.ask_size);
    const ageMs = Number.isFinite(ts) ? Date.now() - ts : Infinity;
    const raw = tick.raw && typeof tick.raw === "object" ? tick.raw : {};
    const topBids = Array.isArray(raw.top_bids) ? raw.top_bids : [];
    const topAsks = Array.isArray(raw.top_asks) ? raw.top_asks : [];
    const depthBid = num(topBids[0]?.price);
    const depthAsk = num(topAsks[0]?.price);
    const parity = topBids.length > 0 && topAsks.length > 0
      && depthBid != null && depthAsk != null
      && Math.abs(depthBid - bid) <= 0.000001 && Math.abs(depthAsk - ask) <= 0.000001;
    if (!symbol || !activeUniverseSymbols.has(symbol) || !Number.isFinite(ts) || ageMs < 0 || ageMs > 60000
      || raw.data_quality !== "verified" || raw.verified !== true
      || bid == null || ask == null || last == null || bid <= 0 || ask < bid || last <= 0
      || bidSize == null || askSize == null || bidSize <= 0 || askSize <= 0
      || !["TOPTRADER_PUBLIC_REST", "TOPTRADER_PUBLIC_WEBSOCKET"].includes(raw.provider) || !parity) continue;
    if (!verifiedBySymbol.has(symbol)) {
      verifiedBySymbol.set(symbol, {
        symbol, current_price: bid, last_quote_ts: tick.ts, source: "TOPTRADER_REALTIME",
        bid, ask, last, bid_size: bidSize, ask_size: askSize,
        score: null, verified: true, raw
      });
    }
  }
  const verifiedBookField = [...verifiedBySymbol.values()].filter((x: any) => activeUniverseSymbols.has(x.symbol));
  const sessionDecisions = session
    ? rawDecisions.filter((d: any) => d.session_id === session.id)
    : rawDecisions;
  const latestDecisionBar = sessionDecisions[0]?.bar_end ?? null;
  const latestBarDecisions = latestDecisionBar
    ? sessionDecisions.filter((d: any) => d.bar_end === latestDecisionBar)
    : [];
  const blockedDecisionCount = latestBarDecisions.filter((d: any) => d.execution_blocked === true).length;
  const verifiedBookDecisionCount = latestBarDecisions.filter((d: any) =>
    d.feed_verified === true && d.verified_book === true && d.execution_blocked === false
  ).length;
  const paperOrdersForRuntime = paperRuntime?.session_id
    ? rawPaperOrders.filter((o: any) => o.session_id === paperRuntime.session_id)
    : rawPaperOrders;
  const signals = session ? rawSignals.filter((s:any) => s.session_id === session.id) : [];
  const snapshots = session ? rawSnapshots.filter((s:any) => s.session_id === session.id) : [];
  const marketIndex = indexResult.status === "fulfilled" ? indexResult.value : null;
  if (marketIndex?.latest_ts) {
    const indexAgeMs = Math.max(0, Date.now() - Date.parse(marketIndex.latest_ts));
    marketIndex.age_ms = Number.isFinite(indexAgeMs) ? indexAgeMs : null;
    marketIndex.freshness_status = indexAgeMs <= 20 * 60 * 1000
      ? "DELAYED_RECENT"
      : (marketOpen() ? "STALE_DURING_MARKET_WINDOW" : "LAST_BAR_OUTSIDE_MARKET_WINDOW");
    marketIndex.execution_grade = false;
    marketIndex.display_grade = true;
  }
  const retainedDecisionRows = decisionResult.status === "fulfilled"
    ? (decisionResult.value.count ?? rawDecisions.length)
    : null;
  const topTrader = topTraderResult.status === "fulfilled" ? topTraderResult.value : null;

  const fastLatestTs = fast
    .map((x:any) => x.last_quote_ts)
    .filter(Boolean)
    .sort()
    .at(-1) ?? null;
  const fastAgeMs = fastLatestTs ? Math.max(0, Date.now() - Date.parse(fastLatestTs)) : Infinity;
  const fastIsFresh = fast.length > 0 && fastAgeMs <= 60000;

  const fallbackMarketField = fastIsFresh
    ? fast.map((x: any) => ({
        symbol: String(x.symbol).toUpperCase(),
        current_price: Number(x.current_price),
        last_quote_ts: x.last_quote_ts ?? null,
        source: x.source ?? null,
        score: x.score ?? null,
        verified: false
      })).filter((x: any) => Number.isFinite(x.current_price))
    : (topTrader?.quotes ?? []).map((x: any) => ({
        symbol: String(x.symbol).toUpperCase(),
        current_price: Number(x.last),
        last_quote_ts: x.source_ts ?? null,
        source: "TOPTRADER_PUBLIC_REST",
        verified: false
      })).filter((x:any) => Number.isFinite(Number(x.current_price)));
  const verifiedSymbolsSet = new Set(verifiedBookField.map((x: any) => x.symbol));
  const valuationMarketField = [
    ...verifiedBookField,
    ...fallbackMarketField.filter((x: any) => !verifiedSymbolsSet.has(String(x.symbol).toUpperCase()))
  ];

  const marketField = valuationMarketField.slice(0, 24);
  const latestObservationQuoteTs = valuationMarketField.map((x: any) => x.last_quote_ts).filter(Boolean).sort().at(-1) ?? null;
  const latestAge = latestObservationQuoteTs ? Math.max(0, Date.now() - Date.parse(latestObservationQuoteTs)) : null;
  const latestVerifiedQuoteTs = verifiedBookField.map((x: any) => x.last_quote_ts).filter(Boolean).sort().at(-1) ?? null;
  const latestVerifiedBookAgeMs = latestVerifiedQuoteTs ? Math.max(0, Date.now() - Date.parse(latestVerifiedQuoteTs)) : null;
  // Public-fallback display observations must never be presented as the latest verified execution quote.
  const latestQuoteTs = latestVerifiedQuoteTs;
  const activeUniverseMap = new Map(activeUniverse.map((x: any) => [String(x.symbol).toUpperCase(), String(x.market ?? "").toUpperCase()]));
  const liveQuoteRows = valuationMarketField.filter((x: any) => {
    const ts = x.last_quote_ts ? Date.parse(x.last_quote_ts) : NaN;
    return Number.isFinite(Number(x.current_price)) && Number(x.current_price) > 0 && Number.isFinite(ts) && Date.now() - ts >= 0 && Date.now() - ts <= 15 * 60 * 1000;
  });
  const liveQuoteSymbols = new Set(liveQuoteRows.map((x: any) => String(x.symbol).toUpperCase()));
  const activeSet = [...activeUniverseMap.entries()].filter(([, market]) => market === "SET").map(([symbol]) => symbol);
  const activeMai = [...activeUniverseMap.entries()].filter(([, market]) => market === "MAI").map(([symbol]) => symbol);

  const runtimeHeartbeat = paperRuntime?.last_heartbeat ?? paperRuntime?.updated_at ?? null;
  const parsedHeartbeat = runtimeHeartbeat ? Date.parse(runtimeHeartbeat) : NaN;
  const runtimeHeartbeatAt = Number.isFinite(parsedHeartbeat) ? parsedHeartbeat : null;
  const runtimeHeartbeatAgeMs = runtimeHeartbeatAt === null ? null : Math.max(0, Date.now() - runtimeHeartbeatAt);
  // Permit only a small clock-skew tolerance; a materially future-dated heartbeat is not evidence of health.
  const runtimeHeartbeatTooFarInFuture = runtimeHeartbeatAt !== null && runtimeHeartbeatAt > Date.now() + 2000;
  // The persisted runtime heartbeat is refreshed by the 5-minute pg_cron paper cycle.
  // Allow one missed scheduler interval, but keep market quote freshness independent at 60 seconds.
  const paperRuntimeFresh = runtimeHeartbeatAgeMs !== null
    && !runtimeHeartbeatTooFarInFuture
    && runtimeHeartbeatAgeMs <= 360000;
  const paperRuntimeDisplayStatus = paperRuntime
    ? (runtimeHeartbeatTooFarInFuture ? "FUTURE_HEARTBEAT" : paperRuntimeFresh ? String(paperRuntime.status ?? "UNKNOWN").toUpperCase() : "STALE_HEARTBEAT")
    : "NO_RUNTIME";

  const paperOrderRows = paperOrdersForRuntime.slice(0, 24).map((o: any) => {
    const dbStatus = String(o.status ?? "UNKNOWN").toUpperCase();
    const timeValue = o.updated_at ?? o.created_at;
    const parsedOrderTime = timeValue ? Date.parse(timeValue) : NaN;
    const orderAgeMs = Number.isFinite(parsedOrderTime) ? Math.max(0, Date.now() - parsedOrderTime) : null;
    const staleQueued = dbStatus === "QUEUED" && (orderAgeMs === null || orderAgeMs > 90000 || !paperRuntimeFresh);
    return {
      ...o,
      qty: Number(o.qty_requested ?? 0),
      filled_qty: Number(o.qty_filled ?? 0),
      avg_fill_price: o.fill_price ?? null,
      database_status: dbStatus,
      status: staleQueued ? "STALE_QUEUED" : dbStatus,
      stale: staleQueued || !paperRuntimeFresh,
      stale_age_ms: orderAgeMs
    };
  });

  const paperFillRows = paperOrdersForRuntime
    .filter((o: any) => Number(o.qty_filled ?? 0) > 0 && o.fill_price != null)
    .slice(0, 24)
    .map((o: any) => ({
      id: o.id,
      order_id: o.id,
      symbol: o.symbol,
      side: o.side,
      ts: o.filled_at ?? o.updated_at ?? o.created_at,
      qty: Number(o.qty_filled ?? 0),
      price: Number(o.fill_price),
      fee: Number(o.estimated_fee ?? 0),
      slippage: Number(o.estimated_slippage ?? 0),
      status: String(o.status ?? "FILLED").toUpperCase(),
      execution_quote_ts: o.execution_quote_ts ?? null,
      fill_model: "NEXT_BAR_BID_ASK"
    }));

  const safeSignals = signals.slice(0, 40).map((s: any) => ({
    id: s.id,
    symbol: s.symbol,
    ts: s.ts,
    action: s.action,
    reason: null
  }));

  const paperPositionRows = rawPaperPositions.map((p: any) => {
    const q = valuationMarketField.find((x: any) => String(x.symbol).toUpperCase() === String(p.symbol).toUpperCase());
    const qty = Number(p.qty ?? 0);
    const quoteTs = q?.last_quote_ts ?? null;
    const quoteAgeMs = quoteTs ? Math.max(0, Date.now() - Date.parse(quoteTs)) : null;
    const quoteTimestampValid = quoteAgeMs !== null && Number.isFinite(quoteAgeMs);
    const quoteFreshForValuation = quoteTimestampValid && quoteAgeMs <= 60000 && q?.verified === true;
    const lastKnownPrice = q && Number.isFinite(Number(q.current_price)) ? Number(q.current_price) : null;
    const currentPrice = quoteFreshForValuation ? lastKnownPrice : null;
    const marketValue = currentPrice !== null ? qty * currentPrice : null;
    const costBasis = p.cost_basis == null ? null : num(p.cost_basis);
    const unrealizedPnl = marketValue !== null && costBasis !== null ? marketValue - costBasis : null;
    return {
      ...p,
      quantity: qty,
      current_price: currentPrice,
      last_known_price: lastKnownPrice,
      last_quote_ts: quoteTs,
      quote_age_ms: quoteAgeMs,
      quote_source: q?.source ?? null,
      valuation_status: currentPrice !== null ? "VERIFIED_TOPTRADER_BID" : (lastKnownPrice !== null ? "UNVERIFIED_OR_STALE_QUOTE" : "NO_VERIFIED_QUOTE"),
      market_value: marketValue,
      unrealized_pnl: unrealizedPnl
    };
  });
  const openPaperPositions = paperPositionRows.filter((p: any) => Number(p.quantity ?? 0) > 0);
  const positionValuesComplete = openPaperPositions.every((p: any) => p.market_value !== null);
  const positionPnlComplete = openPaperPositions.every((p: any) => p.unrealized_pnl !== null);
  const paperMarketValue = positionValuesComplete
    ? openPaperPositions.reduce((sum: number, p: any) => sum + Number(p.market_value ?? 0), 0)
    : null;
  const paperUnrealizedPnl = positionPnlComplete
    ? openPaperPositions.reduce((sum: number, p: any) => sum + Number(p.unrealized_pnl ?? 0), 0)
    : null;
  const paperOrderTotal = paperOrdersResult.status === "fulfilled"
    ? (paperOrdersResult.value.count ?? rawPaperOrders.length)
    : null;
  const latestSnapshot = snapshots[0] ?? null;
  const signalCounts = {
    emitted_count: safeSignals.length,
    candidate_decisions_today: latestBarDecisions.length,
    buy_candidates_today: latestBarDecisions.filter((x:any) => x.candidate_action === "BUY_CANDIDATE" || x.candidate_action === "BUY").length,
    sell_candidates_today: latestBarDecisions.filter((x:any) => x.candidate_action === "SELL_CANDIDATE" || x.candidate_action === "SELL").length,
    blocked_candidates_today: blockedDecisionCount,
    verified_book_candidates_today: verifiedBookDecisionCount,
    retained_decision_rows: retainedDecisionRows,
    latest_bar_end: latestDecisionBar,
    status: blockedDecisionCount > 0 ? "DECISIONS_BLOCKED_UNVERIFIED_FEED" : (latestBarDecisions.length ? "DECISIONS_PRESENT" : (safeSignals.length ? "SIGNALS_PRESENT" : "NO_CANDIDATES"))
  };

  const dbResultsByName: [string, any][] = [
    ["session", sessionResult], ["execution_control", controlResult], ["fast_live_state", fastResult],
    ["signals", signalResult], ["portfolio_snapshots", snapshotResult], ["paper_runtime", paperRuntimeResult],
    ["paper_orders", paperOrdersResult], ["paper_positions", paperPositionsResult], ["universe", universeResult],
    ["shadow_decisions", decisionResult], ["verified_book_ticks", verifiedBookResult],
    ["verified_15m_bars", barResult], ["paper_equity_snapshots", equitySnapshotResult],
    ["strategy_readiness", strategyReadinessResult]
  ];
  const hasFailure = (r: any) =>
    r.status === "rejected" || (r.status === "fulfilled" && Boolean(r.value?.error));
  const sourceFailures: { message: string; code: string; failure_code?: string; http_status?: number | null }[] = dbResultsByName
    .filter(([, r]) => hasFailure(r))
    .map(([name, r]) => ({
      message: r.status === "rejected" ? "SOURCE_TIMEOUT_OR_REJECTED" : "SOURCE_QUERY_FAILED",
      code: name,
      ...describeSourceFailure(r)
    }));
  if (indexResult.status === "rejected" || (indexResult.status === "fulfilled" && !indexResult.value?.ok))
    sourceFailures.push({ message: "EXTERNAL_SOURCE_UNAVAILABLE", code: "market_index" });
  if (topTraderResult.status === "rejected" || (topTraderResult.status === "fulfilled" && !topTraderResult.value?.ok))
    sourceFailures.push({ message: "EXTERNAL_SOURCE_UNAVAILABLE", code: "toptrader_display" });
  const partial = sourceFailures.length > 0;

  const verifiedExecutionFeed = verifiedBookField.length > 0;
  const verifiedBookCoveragePct = activeUniverseMap.size > 0
    ? Math.round(verifiedBookField.length / activeUniverseMap.size * 10000) / 100
    : 0;
  // V1.5 requires verified books per eligible symbol; 80% universe coverage is shown as a diagnostic only.
  const coverageTargetMet = verifiedExecutionFeed && verifiedBookCoveragePct >= 80;
  const feedCoverageReady = verifiedExecutionFeed;
  const readinessBlockers: string[] = [];
  if (!session) readinessBlockers.push("NO_OPEN_SESSION_FOR_TRADE_DATE");
  if (!marketOpen()) readinessBlockers.push("OUTSIDE_MARKET_WINDOW");
  if (!paperRuntime) readinessBlockers.push("NO_PAPER_RUNTIME");
  else if (!paperRuntimeFresh) readinessBlockers.push("STALE_PAPER_RUNTIME_HEARTBEAT");
  if (!verifiedExecutionFeed) readinessBlockers.push("NO_VERIFIED_EXECUTION_GRADE_MARKET_FEED");
  if (!controlResult || controlResult.status !== "fulfilled" || !controlResult.value?.data)
    readinessBlockers.push("EXECUTION_CONTROL_UNAVAILABLE");
  if (control?.kill_switch) readinessBlockers.push("KILL_SWITCH_ENGAGED");

  const latestVerifiedBar = rawBars[0] ?? null;
  const latestVerifiedBarEnd = latestVerifiedBar?.bar_end ?? null;
  const latestVerifiedBarRows = latestVerifiedBarEnd
    ? rawBars.filter((row: any) => row.bar_end === latestVerifiedBarEnd)
    : [];
  const latestVerifiedBarAgeMs = latestVerifiedBarEnd
    ? Math.max(0, Date.now() - Date.parse(latestVerifiedBarEnd))
    : null;
  const latestVerifiedBarTradeTicks = latestVerifiedBarRows.reduce(
    (sum: number, row: any) => sum + Number(row.tick_count ?? 0), 0
  );
  const latestVerifiedBarBookTicks = latestVerifiedBarRows.reduce(
    (sum: number, row: any) => sum + Number(row.verified_book_tick_count ?? 0), 0
  );
  const latestEquitySnapshot = rawEquitySnapshots[0] ?? null;
  const latestEquityAgeMs = latestEquitySnapshot?.ts
    ? Math.max(0, Date.now() - Date.parse(latestEquitySnapshot.ts))
    : null;
  const currentMarketOpen = marketOpen();
  if (strategyReadiness) {
    const strategyBlockers = Array.isArray(strategyReadiness.blockers) ? strategyReadiness.blockers : [];
    for (const blocker of strategyBlockers) {
      if (blocker !== "NO_OPEN_SESSION" && !readinessBlockers.includes(String(blocker))) {
        readinessBlockers.push(String(blocker));
      }
    }
  } else {
    readinessBlockers.push("STRATEGY_READINESS_UNAVAILABLE");
  }
  const riskLimitsConfigured = Boolean(control)
    && Number(control.max_order_notional ?? 0) > 0
    && Number(control.max_daily_loss ?? 0) > 0
    && Number(control.max_daily_turnover ?? 0) > 0
    && Number(control.max_orders_per_minute ?? 0) > 0;
  const latestFillCount = rawPaperOrders.filter(
    (order: any) => Number(order.qty_filled ?? 0) > 0 && order.fill_price != null
  ).length;

  const agentMonitor = {
    generated_at: new Date().toISOString(),
    market_open: currentMarketOpen,
    paper_only: true,
    live_execution_allowed: false,
    scanner: {
      status: activeUniverse.length > 0 ? "READY" : "NO_UNIVERSE",
      active_universe: activeUniverse.length,
      active_set: activeSet.length,
      active_mai: activeMai.length
    },
    feed_guard: {
      status: verifiedBookField.length > 0
        ? (coverageTargetMet ? "VERIFIED_COVERAGE_TARGET_MET" : "VERIFIED_PARTIAL")
        : "NO_CURRENT_VERIFIED_BOOK",
      verified_symbols: verifiedBookField.length,
      coverage_pct: verifiedBookCoveragePct,
      latest_quote_ts: latestQuoteTs,
      latest_quote_age_ms: latestVerifiedBookAgeMs,
      source: verifiedBookField.length > 0 ? "TOPTRADER_REALTIME" : null
    },
    bar_builder: {
      status: latestVerifiedBar
        ? (currentMarketOpen && latestVerifiedBarAgeMs !== null && latestVerifiedBarAgeMs <= 25 * 60 * 1000
          ? "FRESH_COMPLETED_BAR"
          : "LAST_VERIFIED_BAR")
        : "NO_VERIFIED_TRADE_BARS",
      latest_bar_end: latestVerifiedBarEnd,
      age_ms: latestVerifiedBarAgeMs,
      symbols: latestVerifiedBarRows.length,
      trade_ticks: latestVerifiedBarTradeTicks,
      verified_book_ticks: latestVerifiedBarBookTicks
    },
    quality_gate: {
      status: latestBarDecisions.length
        ? (blockedDecisionCount > 0 ? "BLOCKED_UNVERIFIED" : "DECISIONS_PRESENT")
        : (latestVerifiedBar ? "NO_CANDIDATES" : "NO_VERIFIED_BAR"),
      latest_bar_end: latestDecisionBar,
      decision_rows: latestBarDecisions.length,
      buy_candidates: latestBarDecisions.filter((row: any) => row.candidate_action === "BUY_CANDIDATE" || row.candidate_action === "BUY").length,
      sell_candidates: latestBarDecisions.filter((row: any) => row.candidate_action === "SELL_CANDIDATE" || row.candidate_action === "SELL").length,
      blocked_candidates: blockedDecisionCount,
      verified_book_candidates: verifiedBookDecisionCount,
      minimum_history_bars: Number(strategyReadiness?.min_history_bars ?? 50),
      symbols_with_minimum_history: Number(strategyReadiness?.symbols_with_quality_gate_history ?? 0),
      history_status: Number(strategyReadiness?.symbols_with_quality_gate_history ?? 0) > 0
        ? "MINIMUM_HISTORY_AVAILABLE"
        : "COLLECTING_VERIFIED_15M_HISTORY"
    },
    sizer: {
      status: !riskLimitsConfigured
        ? "RISK_LIMITS_UNKNOWN"
        : (control?.execution_mode === "paper" && control?.armed === false && control?.kill_switch === false
          ? "PAPER_SAFE_CONTROLS"
          : (control?.kill_switch === true ? "KILL_SWITCH_ACTIVE" : "RISK_LIMITS_CONFIGURED")),
      execution_mode: control?.execution_mode ?? null,
      max_order_notional: control?.max_order_notional ?? null,
      max_daily_loss: control?.max_daily_loss ?? null,
      max_daily_turnover: control?.max_daily_turnover ?? null,
      max_orders_per_minute: control?.max_orders_per_minute ?? null,
      armed: Boolean(control?.armed),
      kill_switch: Boolean(control?.kill_switch)
    },
    executor: {
      status: !currentMarketOpen
        ? "MONITORING_MARKET_CLOSED"
        : (!paperRuntimeFresh ? "STALE_OR_MISSING_RUNTIME" : (session ? "PAPER_SESSION_ACTIVE" : "BLOCKED_NO_SESSION")),
      runtime_status: paperRuntime?.status ?? "NO_RUNTIME",
      runtime_fresh: paperRuntimeFresh,
      heartbeat_age_ms: runtimeHeartbeatAgeMs,
      last_heartbeat: runtimeHeartbeat,
      session_id: paperRuntime?.session_id ?? null,
      orders_total: paperOrderTotal,
      open_positions: openPaperPositions.length,
      live_execution_allowed: false
    },
    logger: {
      status: paperOrdersResult.status === "fulfilled" ? "LEDGER_READABLE" : "LEDGER_UNAVAILABLE",
      orders_total: paperOrderTotal,
      orders_returned: paperOrderRows.length,
      fills_recorded: latestFillCount,
      decisions_recorded: retainedDecisionRows,
      latest_order_at: paperOrderRows[0]?.created_at ?? null
    },
    equity: {
      status: !latestEquitySnapshot
        ? "NO_SNAPSHOT"
        : (latestEquityAgeMs !== null && latestEquityAgeMs <= 30 * 60 * 1000
          ? "RECENT_SNAPSHOT"
          : "STALE_LAST_CONFIRMED"),
      as_of: latestEquitySnapshot?.ts ?? null,
      age_ms: latestEquityAgeMs,
      cash: latestEquitySnapshot ? Number(latestEquitySnapshot.cash) : null,
      market_value: latestEquitySnapshot ? Number(latestEquitySnapshot.market_value) : null,
      equity: latestEquitySnapshot ? Number(latestEquitySnapshot.equity) : null,
      realized_pnl: latestEquitySnapshot ? Number(latestEquitySnapshot.realized_pnl) : null,
      unrealized_pnl: latestEquitySnapshot ? Number(latestEquitySnapshot.unrealized_pnl) : null,
      drawdown_thb: latestEquitySnapshot ? Number(latestEquitySnapshot.drawdown_thb) : null,
      drawdown_pct: latestEquitySnapshot ? Number(latestEquitySnapshot.drawdown_pct) : null
    }
  };

  return {
    ok: true,
    public_safe: true,
    partial_data: partial || readinessBlockers.length > 0,
    generated_at: new Date().toISOString(),
    strategy_version: STRATEGY,
    as_of_date: targetDate,
    system_readiness: {
      status: readinessBlockers.length ? "BLOCKED" : "READY_FOR_PAPER_ONLY",
      paper_only: true,
      real_money_execution_enabled: false,
      current_session_open: Boolean(session) && marketOpen(),
      runtime_heartbeat_fresh: paperRuntimeFresh,
      market_feed_verified_for_execution: feedCoverageReady,
      verified_book_coverage_pct: verifiedBookCoveragePct,
      verified_book_coverage_target_met: coverageTargetMet,
      quality_gate_history_ready: Number(strategyReadiness?.symbols_with_quality_gate_history ?? 0) > 0,
      quality_gate_min_history_bars: Number(strategyReadiness?.min_history_bars ?? 50),
      symbols_with_quality_gate_history: Number(strategyReadiness?.symbols_with_quality_gate_history ?? 0),
      stale_queued_orders: paperOrderRows.filter((o: any) => o.status === "STALE_QUEUED").length,
      blockers: readinessBlockers
    },
    // Independent v1.5 intraday OBSERVE contract. This never grants order authority.
    observer_readiness: strategyReadiness ? {
      promotion_status: strategyReadiness.promotion_status ?? "BLOCKED",
      session_id: strategyReadiness.session_id ?? null,
      strategy_version: strategyReadiness.strategy_version ?? STRATEGY,
      eligible_symbols: Number(strategyReadiness.eligible_symbols ?? 0),
      symbols_with_quality_gate_history: Number(strategyReadiness.symbols_with_quality_gate_history ?? 0),
      min_history_bars: Number(strategyReadiness.min_history_bars ?? 50),
      verified_latest_bar_symbols: Number(strategyReadiness.verified_latest_bar_symbols ?? 0),
      buy_candidates: Number(strategyReadiness.buy_candidates ?? 0),
      sell_candidates: Number(strategyReadiness.sell_candidates ?? 0),
      latest_verified_bar_end: strategyReadiness.latest_verified_bar_end ?? null,
      latest_source: strategyReadiness.latest_source ?? null,
      blockers: Array.isArray(strategyReadiness.blockers) ? strategyReadiness.blockers : [],
      paper_ready: false,
      orders_allowed: false,
      live_execution_allowed: false
    } : {
      promotion_status: "BLOCKED",
      eligible_symbols: 0,
      symbols_with_quality_gate_history: 0,
      min_history_bars: 50,
      verified_latest_bar_symbols: 0,
      blockers: ["STRATEGY_READINESS_UNAVAILABLE"],
      paper_ready: false,
      orders_allowed: false,
      live_execution_allowed: false
    },
    market_index: marketIndex,
    universe_coverage: {
      active_universe: activeUniverseMap.size,
      active_set: activeSet.length,
      active_mai: activeMai.length,
      live_snapshot_symbols: liveQuoteSymbols.size,
      live_snapshot_set: activeSet.filter((symbol: string) => liveQuoteSymbols.has(symbol)).length,
      live_snapshot_mai: activeMai.filter((symbol: string) => liveQuoteSymbols.has(symbol)).length,
      verified_book: feedCoverageReady,
      verified_book_coverage_target_met: coverageTargetMet,
      verified_book_coverage_target_pct: 80,
      verified_realtime: verifiedExecutionFeed,
      verified_book_symbols: verifiedBookField.length,
      verified_book_coverage_pct: verifiedBookCoveragePct,
      latest_quote_ts: latestQuoteTs,
      source_quality: verifiedBookField.length > 0
        ? "FRESH_TOPTRADER_ORDER_BOOK"
        : (fastIsFresh ? "UNVERIFIED_FAST_SNAPSHOT" : "PUBLIC_FALLBACK_OR_STALE_FAST_STATE")
    },
    sessions: session ? [{
      id: session.id,
      session_date: session.session_date,
      mode: session.mode,
      strategy_version: session.strategy_version,
      status: session.status,
      initial_capital: Number(session.initial_capital ?? 30000),
      started_at: session.started_at ?? null
    }] : [],
    paper_live: {
      experiment_code: PAPER_EXPERIMENT,
      strategy_version: STRATEGY,
      status: readinessBlockers.length ? "BLOCKED" : paperRuntimeDisplayStatus,
      reported_status: !marketOpen()
        ? "MONITORING_MARKET_CLOSED"
        : (readinessBlockers.length ? "BLOCKED" : (paperRuntime?.status ?? "UNKNOWN")),
      runtime_status: paperRuntime?.status ?? null,
      runtime_fresh: paperRuntimeFresh,
      heartbeat_age_ms: runtimeHeartbeatAgeMs,
      last_heartbeat: runtimeHeartbeat,
      last_signal_bar_end: paperRuntime?.last_signal_bar_end ?? null,
      session_id: paperRuntime?.session_id ?? null,
      initial_capital: paperRuntime ? Number(paperRuntime.initial_capital ?? 30000) : 30000,
      cash: paperRuntime ? Number(paperRuntime.cash ?? 0) : null,
      reserved_cash: paperRuntime ? Number(paperRuntime.reserved_cash ?? 0) : null,
      available_cash: paperRuntime ? Number(paperRuntime.cash ?? 0) - Number(paperRuntime.reserved_cash ?? 0) : null,
      realized_pnl: paperRuntime ? Number(paperRuntime.realized_pnl ?? 0) : null,
      fees: paperRuntime ? Number(paperRuntime.fees ?? 0) : null,
      paper_only: paperRuntime ? Boolean(paperRuntime.paper_only) : true,
      fill_model: paperRuntime?.fill_model ?? "NEXT_BAR_BID_ASK",
      orders_total: paperOrderTotal,
      orders_returned: paperOrderRows.length,
      positions_returned: paperPositionRows.length,
      data_quality: paperRuntimeFresh ? "RECENT" : "STALE"
    },
    positions: paperPositionRows,
    orders: paperOrderRows,
    fills: paperFillRows,
    signals: safeSignals,
    decision_audit: latestBarDecisions.slice(0, 100).map((d: any) => ({
      symbol: d.symbol,
      bar_end: d.bar_end,
      close: d.close == null ? null : Number(d.close),
      candidate_action: d.candidate_action,
      ema8: d.ema8 == null ? null : Number(d.ema8),
      ema20: d.ema20 == null ? null : Number(d.ema20),
      ema50: d.ema50 == null ? null : Number(d.ema50),
      momentum_4: d.momentum_4 == null ? null : Number(d.momentum_4),
      momentum_16: d.momentum_16 == null ? null : Number(d.momentum_16),
      atr14_pct: d.atr14_pct == null ? null : Number(d.atr14_pct),
      quality_score: d.quality_score == null ? null : Number(d.quality_score),
      bar_count: Number(d.bar_count ?? 0),
      execution_blocked: Boolean(d.execution_blocked),
      feed_verified: Boolean(d.feed_verified),
      verified_book: Boolean(d.verified_book),
      reason: d.reason ?? null
    })),
    snapshots: snapshots.slice(0, 24),
    agent_monitor: agentMonitor,
    paper_equity: agentMonitor.equity,
    equity_history: rawEquitySnapshots.slice(0, 24),
    ticks: marketField,
    market_field: marketField,
    signal_state: signalCounts,
    counts: {
      audits: 0,
      fills: paperFillRows.length,
      bars: rawBars.length,
      equity_snapshots: rawEquitySnapshots.length,
      snapshots: snapshots.length,
      ticks: marketField.length,
      signals: safeSignals.length,
      candidate_decisions: latestBarDecisions.length,
      blocked_candidates: blockedDecisionCount,
      retained_decision_rows: retainedDecisionRows,
      orders: paperOrderRows.length,
      positions: paperPositionRows.length,
      paper_live_orders_total: paperOrderTotal ?? 0
    },
    execution_control: control ? {
      execution_mode: control.execution_mode,
      armed: Boolean(control.armed),
      kill_switch: Boolean(control.kill_switch),
      max_daily_loss: control.max_daily_loss,
      max_daily_turnover: control.max_daily_turnover,
      max_order_notional: control.max_order_notional,
      max_orders_per_minute: control.max_orders_per_minute,
      updated_at: control.updated_at
    } : null,
    market_feed: {
      status: coverageTargetMet
        ? "VERIFIED_BOOK_COVERAGE_TARGET_MET"
        : verifiedExecutionFeed
          ? "VERIFIED_BOOK_PARTIAL_COVERAGE"
          : (marketField.length
            ? (latestAge != null && latestAge <= 30000 ? "UNVERIFIED_RECENT" : "STALE_OR_UNKNOWN")
            : "NO_CURRENT_SNAPSHOT"),
      verified_realtime: verifiedExecutionFeed,
      verified_book_coverage_ready: feedCoverageReady,
      verified_book_coverage_target_met: coverageTargetMet,
      verified_book_coverage_target_pct: 80,
      verified_book_symbols: verifiedBookField.length,
      verified_book_coverage_pct: verifiedBookCoveragePct,
      public_fallback: !verifiedExecutionFeed && Boolean(topTrader?.ok),
      latest_source: verifiedExecutionFeed ? "TOPTRADER_REALTIME" : (marketField[0]?.source ?? topTrader?.source ?? null),
      latest_age_ms: verifiedExecutionFeed ? latestVerifiedBookAgeMs : latestAge,
      sources: [...new Set(marketField.map((x:any) => x.source).filter(Boolean))]
    },
    portfolio: paperRuntime ? {
      cash: Number(paperRuntime.cash ?? 0),
      reserved_cash: Number(paperRuntime.reserved_cash ?? 0),
      available_cash: Number(paperRuntime.cash ?? 0) - Number(paperRuntime.reserved_cash ?? 0),
      market_value: paperMarketValue,
      gross_exposure: paperMarketValue,
      realized_pnl: Number(paperRuntime.realized_pnl ?? 0),
      unrealized_pnl: paperUnrealizedPnl,
      fees: Number(paperRuntime.fees ?? 0),
      as_of: runtimeHeartbeat,
      data_status: paperRuntimeFresh ? "RUNTIME_RECENT" : "STALE_RUNTIME",
      valuation_status: positionValuesComplete && positionPnlComplete
        ? (verifiedExecutionFeed ? "COMPLETE_VERIFIED_TOPTRADER_BID_MARKS" : "COMPLETE_NO_OPEN_POSITIONS")
        : "PARTIAL_QUOTES_OR_STALE_QUOTES"
    } : null,
    errors: sourceFailures
  };
}


async function buildProfitHistory() {
  // Read-only endpoint: the persisted daily ledger is materialized by the scheduled
  // Bangkok EOD job. Do not run a mutating reconciliation RPC on every dashboard poll.
  const [dailyResult, runtimeResult] = await Promise.all([
    supabase
      .from("luna_paper_daily_pnl")
      .select("trade_date,daily_realized_pnl,cumulative_realized_pnl,fill_count,buy_count,sell_count,daily_fees,daily_slippage,cash_after,record_source,updated_at,finalized_at")
      .eq("experiment_code", PAPER_EXPERIMENT)
      .eq("strategy_version", STRATEGY)
      .order("trade_date", { ascending: true })
      .limit(500)
      .retry(false),
    supabase
      .from("luna_paper_live_runtime")
      .select("realized_pnl,updated_at,last_heartbeat,status,paper_only")
      .eq("experiment_code", PAPER_EXPERIMENT)
      .eq("strategy_version", STRATEGY)
      .order("updated_at", { ascending: false })
      .limit(1)
      .maybeSingle()
      .retry(false)
  ]);

  if (dailyResult.error) {
    console.error("daily paper P&L history query failed", dailyResult.error);
    throw new Error("DAILY_PNL_HISTORY_UNAVAILABLE");
  }
  if (runtimeResult.error) {
    console.error("paper runtime reconciliation query failed", runtimeResult.error);
    throw new Error("PAPER_RUNTIME_RECONCILIATION_UNAVAILABLE");
  }

  const daily = Array.isArray(dailyResult.data) ? dailyResult.data : [];
  const latest = daily.length ? daily[daily.length - 1] : null;
  const runtimePnl = runtimeResult.data?.realized_pnl == null
    ? null
    : Number(runtimeResult.data.realized_pnl);
  const ledgerPnl = latest?.cumulative_realized_pnl == null
    ? null
    : Number(latest.cumulative_realized_pnl);
  const delta = runtimePnl != null && ledgerPnl != null ? runtimePnl - ledgerPnl : null;

  return {
    ok: true,
    public_safe: true,
    view: "profit_history",
    generated_at: new Date().toISOString(),
    timezone: "Asia/Bangkok",
    strategy_version: STRATEGY,
    experiment_code: PAPER_EXPERIMENT,
    basis: "REALIZED_PNL_FROM_PAPER_TRADE_LEDGER",
    daily,
    totals: {
      day_count: daily.length,
      fill_count: daily.reduce((total: number, row: any) => total + Number(row.fill_count ?? 0), 0),
      cumulative_realized_pnl: ledgerPnl
    },
    reconciliation: {
      runtime_realized_pnl: runtimePnl,
      ledger_cumulative_pnl: ledgerPnl,
      delta,
      is_reconciled: delta != null && Math.abs(delta) < 0.01,
      runtime_updated_at: runtimeResult.data?.updated_at ?? null,
      runtime_heartbeat: runtimeResult.data?.last_heartbeat ?? null,
      runtime_status: runtimeResult.data?.status ?? null,
      paper_only: runtimeResult.data?.paper_only === true
    }
  };
}


async function buildQualityShadow() {
  const QUALITY_VERSION = "luna-th1h-v1.5.0-qualitygate-research";
  const OLD_VERSION = "luna-th1h-v1.4.0-15m-riskgated";

  const [
    latestDecisionKeyResult,
    registryResult,
    runtimeResult,
    pilotRuntimeResult,
    positionsResult,
    ordersResult,
    evidenceResult
  ] = await Promise.all([
    // Read only the newest decision key first. The old implementation fetched
    // up to 1,000 wide decision rows and then discarded every bar except the latest.
    supabase
      .from("luna_shadow_15m_decisions")
      .select("session_id,bar_end")
      .eq("strategy_version", QUALITY_VERSION)
      .order("bar_end", { ascending: false })
      .limit(1)
      .maybeSingle()
      .retry(false),
    supabase
      .from("luna_strategy_registry")
      .select("lifecycle_stage,enabled_for_research,enabled_for_paper,enabled_for_customer,evidence_ref,updated_at")
      .eq("strategy_version", QUALITY_VERSION)
      .maybeSingle()
      .retry(false),
    supabase
      .from("luna_paper_live_runtime")
      .select("realized_pnl,cash,reserved_cash,status,paper_only,updated_at,last_heartbeat")
      .eq("experiment_code", LEGACY_EXPERIMENT)
      .eq("strategy_version", OLD_VERSION)
      .order("updated_at", { ascending: false })
      .limit(1)
      .maybeSingle()
      .retry(false),
    supabase
      .from("luna_paper_live_runtime")
      .select("experiment_code,strategy_version,status,paper_only,initial_capital,cash,reserved_cash,realized_pnl,last_heartbeat,updated_at")
      .eq("experiment_code", PAPER_EXPERIMENT)
      .eq("strategy_version", QUALITY_VERSION)
      .order("updated_at", { ascending: false })
      .limit(1)
      .maybeSingle()
      .retry(false),
    supabase
      .from("luna_paper_live_positions")
      .select("symbol,qty,cost_basis")
      .eq("experiment_code", LEGACY_EXPERIMENT)
      .gt("qty", 0)
      .limit(1000)
      .retry(false),
    supabase
      .from("luna_paper_live_orders")
      .select("id", { count: "exact", head: true })
      .eq("experiment_code", PAPER_EXPERIMENT)
      .eq("strategy_version", QUALITY_VERSION)
      .retry(false),
    supabase
      .from("luna_strategy_shadow_evidence_v1")
      .select("as_of_date,strategy_version,action,horizon_bars,window_start,window_end,sample_sessions,signal_bars,signal_count,complete_count,mean_gross_return_pct,median_gross_return_pct,win_rate_pct,win_after_cost_pct,mean_after_cost_return_pct,flat_return_pct,cost_bps,source_basis,execution_model,generated_at")
      .order("as_of_date", { ascending: false })
      .order("strategy_version", { ascending: true })
      .order("action", { ascending: true })
      .order("horizon_bars", { ascending: true })
      .limit(40)
      .retry(false)
  ]);

  for (const [name, result] of [
    ["latest quality decision key", latestDecisionKeyResult],
    ["strategy registry", registryResult],
    ["legacy paper runtime", runtimeResult],
    ["v1.5 paper pilot runtime", pilotRuntimeResult],
    ["preserved paper positions", positionsResult],
    ["quality strategy order count", ordersResult],
    ["persisted shadow performance evidence", evidenceResult]
  ] as const) {
    if (result.error) {
      console.error("quality shadow query failed", name, result.error);
      throw new Error("QUALITY_SHADOW_DATA_UNAVAILABLE");
    }
  }

  const latestSession = latestDecisionKeyResult.data?.session_id ?? null;
  const latestBar = latestDecisionKeyResult.data?.bar_end ?? null;
  let latestRows: any[] = [];
  if (latestBar && latestSession) {
    const latestRowsResult = await supabase
      .from("luna_shadow_15m_decisions")
      .select("session_id,strategy_version,bar_end,symbol,close,candidate_action,ema8,ema20,ema50,momentum_4,momentum_16,atr14_pct,quality_score,verified_book,feed_verified,execution_blocked,reason,formula_revision,created_at")
      .eq("strategy_version", QUALITY_VERSION)
      .eq("session_id", latestSession)
      .eq("bar_end", latestBar)
      .order("symbol", { ascending: true })
      .retry(false);
    if (latestRowsResult.error) {
      console.error("quality shadow latest-bar query failed", latestRowsResult.error);
      throw new Error("QUALITY_SHADOW_DATA_UNAVAILABLE");
    }
    latestRows = Array.isArray(latestRowsResult.data) ? latestRowsResult.data : [];
  }

  let baselineRows: any[] = [];
  if (latestBar && latestSession) {
    const baselineResult = await supabase
      .from("luna_shadow_15m_decisions")
      .select("symbol,candidate_action")
      .eq("session_id", latestSession)
      .eq("strategy_version", OLD_VERSION)
      .eq("bar_end", latestBar)
      .retry(false);
    if (baselineResult.error) {
      console.error("quality shadow baseline comparison failed", baselineResult.error);
      throw new Error("QUALITY_SHADOW_BASELINE_UNAVAILABLE");
    }
    baselineRows = Array.isArray(baselineResult.data) ? baselineResult.data : [];
  }

  const baselineBySymbol = new Map<string, any>(
    baselineRows.map((row: any) => [String(row.symbol).toUpperCase(), row])
  );
  const baselineOverlap = latestRows.filter((row: any) => baselineBySymbol.has(String(row.symbol).toUpperCase()));
  const newOnly = latestRows.filter((row: any) => !baselineBySymbol.has(String(row.symbol).toUpperCase()));
  const actionDisagreements = baselineOverlap.filter((row: any) => {
    const baseline = baselineBySymbol.get(String(row.symbol).toUpperCase());
    return String(baseline?.candidate_action) !== String(row.candidate_action);
  });
  const scores = latestRows
    .map((row: any) => Number(row.quality_score))
    .filter((value: number) => Number.isFinite(value))
    .sort((a: number, b: number) => a - b);
  const medianScore = scores.length
    ? (scores.length % 2
      ? scores[Math.floor(scores.length / 2)]
      : (scores[scores.length / 2 - 1] + scores[scores.length / 2]) / 2)
    : null;

  const positions = Array.isArray(positionsResult.data) ? positionsResult.data : [];
  const positionCosts = positions.map((row: any) => ({
    symbol: String(row.symbol ?? ""),
    cost_basis: Number(row.cost_basis ?? 0)
  })).filter((row: any) => Number.isFinite(row.cost_basis) && row.cost_basis > 0);
  const openCostBasis = positionCosts.reduce((sum: number, row: any) => sum + row.cost_basis, 0);
  const largestPosition = [...positionCosts].sort((a: any, b: any) => b.cost_basis - a.cost_basis)[0] ?? null;
  const oldPaper = runtimeResult.data ?? null;
  const paperPilot = pilotRuntimeResult.data ?? null;
  const registry = registryResult.data ?? null;
  const qualityOrderCount = Number(ordersResult.count ?? 0);

  const evidenceRows = Array.isArray(evidenceResult.data) ? evidenceResult.data : [];
  const latestEvidenceDate = evidenceRows.reduce((latest: string | null, row: any) =>
    !latest || String(row.as_of_date) > latest ? String(row.as_of_date) : latest, null);
  const latestEvidence = latestEvidenceDate
    ? evidenceRows.filter((row: any) => String(row.as_of_date) === latestEvidenceDate)
    : [];
  const pickEvidence = (version: string, action: string, horizon: number) =>
    latestEvidence.find((row: any) =>
      row.strategy_version === version &&
      row.action === action &&
      Number(row.horizon_bars) === horizon
    ) ?? null;

  const baselineBuy4 = pickEvidence(OLD_VERSION, "BUY_CANDIDATE", 4);
  const baselineBuy16 = pickEvidence(OLD_VERSION, "BUY_CANDIDATE", 16);
  const qualityBuy4 = pickEvidence(QUALITY_VERSION, "BUY_CANDIDATE", 4);
  const qualityBuy16 = pickEvidence(QUALITY_VERSION, "BUY_CANDIDATE", 16);
  const market4 = pickEvidence("UNIVERSE_ALL_VERIFIED", "MARKET", 4);
  const market16 = pickEvidence("UNIVERSE_ALL_VERIFIED", "MARKET", 16);

  const preliminaryEvidence = {
    label: qualityBuy4 && qualityBuy16 ? "PERSISTED_OHLC_STUDY" : "NO_PERSISTED_EVIDENCE",
    as_of_date: latestEvidenceDate,
    sample_sessions: Number(market16?.sample_sessions ?? market4?.sample_sessions ?? 0),
    quality_buy_sessions: Number(qualityBuy4?.sample_sessions ?? 0),
    sample_bars: Number(market16?.signal_bars ?? market4?.signal_bars ?? 0),
    baseline_signal_count_4bar: Number(baselineBuy4?.signal_count ?? 0),
    baseline_complete_count_4bar: Number(baselineBuy4?.complete_count ?? 0),
    quality_signal_count_4bar: Number(qualityBuy4?.signal_count ?? 0),
    quality_complete_count_4bar: Number(qualityBuy4?.complete_count ?? 0),
    baseline_avg_gross_4bar_pct: baselineBuy4?.mean_gross_return_pct == null ? null : Number(baselineBuy4.mean_gross_return_pct),
    quality_avg_gross_4bar_pct: qualityBuy4?.mean_gross_return_pct == null ? null : Number(qualityBuy4.mean_gross_return_pct),
    baseline_win_after_40bp_4bar_pct: baselineBuy4?.win_after_cost_pct == null ? null : Number(baselineBuy4.win_after_cost_pct),
    quality_win_after_40bp_4bar_pct: qualityBuy4?.win_after_cost_pct == null ? null : Number(qualityBuy4.win_after_cost_pct),
    baseline_mean_after_cost_4bar_pct: baselineBuy4?.mean_after_cost_return_pct == null ? null : Number(baselineBuy4.mean_after_cost_return_pct),
    quality_mean_after_cost_4bar_pct: qualityBuy4?.mean_after_cost_return_pct == null ? null : Number(qualityBuy4.mean_after_cost_return_pct),
    baseline_avg_gross_16bar_pct: baselineBuy16?.mean_gross_return_pct == null ? null : Number(baselineBuy16.mean_gross_return_pct),
    quality_avg_gross_16bar_pct: qualityBuy16?.mean_gross_return_pct == null ? null : Number(qualityBuy16.mean_gross_return_pct),
    baseline_signal_count_16bar: Number(baselineBuy16?.signal_count ?? 0),
    baseline_complete_count_16bar: Number(baselineBuy16?.complete_count ?? 0),
    quality_signal_count_16bar: Number(qualityBuy16?.signal_count ?? 0),
    quality_complete_count_16bar: Number(qualityBuy16?.complete_count ?? 0),
    quality_win_after_40bp_16bar_pct: qualityBuy16?.win_after_cost_pct == null ? null : Number(qualityBuy16.win_after_cost_pct),
    baseline_mean_after_cost_16bar_pct: baselineBuy16?.mean_after_cost_return_pct == null ? null : Number(baselineBuy16.mean_after_cost_return_pct),
    quality_mean_after_cost_16bar_pct: qualityBuy16?.mean_after_cost_return_pct == null ? null : Number(qualityBuy16.mean_after_cost_return_pct),
    market_mean_after_cost_16bar_pct: market16?.mean_after_cost_return_pct == null ? null : Number(market16.mean_after_cost_return_pct),
    quality_flat_return_4bar_pct: qualityBuy4?.flat_return_pct == null ? null : Number(qualityBuy4.flat_return_pct),
    quality_flat_return_16bar_pct: qualityBuy16?.flat_return_pct == null ? null : Number(qualityBuy16.flat_return_pct),
    market_flat_return_16bar_pct: market16?.flat_return_pct == null ? null : Number(market16.flat_return_pct),
    cost_assumption_bps: Number(qualityBuy4?.cost_bps ?? 40),
    source_basis: qualityBuy4?.source_basis ?? null,
    execution_model: qualityBuy4?.execution_model ?? null,
    conclusion: "NOT_PROMOTION_READY",
    limitations: [
      "Only recent trading sessions are available in the retained intraday bar window",
      "OHLC next-bar-open to horizon-close proxy; not a verified bid/ask fill replay",
      "40 bps round-trip cost is a fixed conservative assumption, not a per-symbol observed spread estimate",
      "A large share of forward returns are flat because intraday bars can contain sparse or unchanged observations",
      "No untouched multi-year intraday holdout or point-in-time universe validation"
    ]
  };

  return {
    ok: true,
    public_safe: true,
    view: "quality_shadow",
    generated_at: new Date().toISOString(),
    timezone: "Asia/Bangkok",
    strategy_version: QUALITY_VERSION,
    engine_status: "OBSERVE_ONLY",
    lifecycle: registry?.lifecycle_stage ?? "UNKNOWN",
    registry: {
      lifecycle_stage: registry?.lifecycle_stage ?? null,
      enabled_for_research: registry?.enabled_for_research === true,
      enabled_for_paper: registry?.enabled_for_paper === true,
      enabled_for_customer: registry?.enabled_for_customer === true,
      evidence_ref: registry?.evidence_ref ?? {},
      updated_at: registry?.updated_at ?? null
    },
    latest_bar_end: latestBar,
    summary: {
      decision_count: latestRows.length,
      buy_candidates: latestRows.filter((row: any) => row.candidate_action === "BUY_CANDIDATE").length,
      sell_candidates: latestRows.filter((row: any) => row.candidate_action === "SELL_CANDIDATE").length,
      verified_book: latestRows.filter((row: any) => row.verified_book === true).length,
      feed_verified: latestRows.filter((row: any) => row.feed_verified === true).length,
      execution_blocked: latestRows.filter((row: any) => row.execution_blocked === true).length,
      average_quality_score: scores.length
        ? scores.reduce((sum: number, value: number) => sum + value, 0) / scores.length
        : null,
      median_quality_score: medianScore
    },
    baseline_comparison: {
      baseline_decision_count: baselineRows.length,
      same_symbol: baselineOverlap.length,
      new_only: newOnly.length,
      action_disagreements: actionDisagreements.length
    },
    recent_decisions: latestRows
      .sort((a: any, b: any) => {
        const scoreA = Number(a.quality_score ?? 0);
        const scoreB = Number(b.quality_score ?? 0);
        return scoreB - scoreA || String(a.symbol).localeCompare(String(b.symbol));
      })
      .slice(0, 20),
    paper_pilot: paperPilot ? {
      experiment_code: PAPER_EXPERIMENT,
      strategy_version: QUALITY_VERSION,
      status: paperPilot.status ?? null,
      paper_only: paperPilot.paper_only === true,
      initial_capital: paperPilot.initial_capital == null ? null : Number(paperPilot.initial_capital),
      cash: paperPilot.cash == null ? null : Number(paperPilot.cash),
      reserved_cash: paperPilot.reserved_cash == null ? null : Number(paperPilot.reserved_cash),
      realized_pnl: paperPilot.realized_pnl == null ? null : Number(paperPilot.realized_pnl),
      last_heartbeat: paperPilot.last_heartbeat ?? null,
      updated_at: paperPilot.updated_at ?? null
    } : null,
    old_paper: {
      strategy_version: OLD_VERSION,
      experiment_code: LEGACY_EXPERIMENT,
      status: oldPaper?.status ?? "UNKNOWN",
      paper_only: oldPaper?.paper_only === true,
      realized_pnl: oldPaper?.realized_pnl == null ? null : Number(oldPaper.realized_pnl),
      cash: oldPaper?.cash == null ? null : Number(oldPaper.cash),
      reserved_cash: oldPaper?.reserved_cash == null ? null : Number(oldPaper.reserved_cash),
      updated_at: oldPaper?.updated_at ?? null,
      last_heartbeat: oldPaper?.last_heartbeat ?? null,
      open_positions: positions.length,
      open_cost_basis: openCostBasis,
      largest_position: largestPosition
    },
    preliminary_evidence: preliminaryEvidence,
    guardrails: {
      paper_orders_created: qualityOrderCount > 0,
      live_orders_created: false,
      live_execution_allowed: false,
      quality_strategy_order_count: qualityOrderCount,
      paper_strategy_enabled: registry?.enabled_for_paper === true,
      paper_pilot_running: paperPilot?.status === "RUNNING" && paperPilot?.paper_only === true,
      paper_pilot_experiment: PAPER_EXPERIMENT
    }
  };
}

async function buildExitReviewView() {
  const [
    reviewsResult,
    runtimeResult,
    strategyResult,
    bindingResult,
    controlsResult,
    positionsResult,
    shadowEvidenceResult,
    activeSessionResult
  ] = await Promise.all([
    supabase
      .from("luna_paper_exit_reviews")
      .select("symbol,as_of_bar_end,decision_bar_end,previous_decision_bar_end,latest_close,average_cost,quantity,gross_unrealized_pnl,gross_return_pct,candidate_action,data_status,exit_state,reason_codes,explanation_th,why_not_sell_th,next_trigger_th,verified_book,feed_verified,execution_blocked,execution_permitted,order_created,stop_atr14_abs,stop_atr14_pct,stop_atr14_bars,stop_verified_atr_bars,stop_hard_reference,stop_trailing_reference,stop_observed_highwater,stop_history_start,stop_bars_after_entry,stop_monitor_status,stop_monitor_as_of,stop_monitor_note,stop_monitor_flags,stop_monitor_execution_permitted,updated_at")
      .eq("experiment_code", PAPER_EXPERIMENT)
      .eq("strategy_version", STRATEGY)
      .order("as_of_bar_end", { ascending: false })
      .order("symbol", { ascending: true })
      .limit(250)
      .retry(false),
    supabase
      .from("luna_paper_live_runtime")
      .select("status,paper_only,last_heartbeat,updated_at,initial_capital,cash,realized_pnl")
      .eq("experiment_code", PAPER_EXPERIMENT)
      .eq("strategy_version", STRATEGY)
      .order("updated_at", { ascending: false })
      .limit(1)
      .maybeSingle()
      .retry(false),
    supabase
      .from("luna_strategy_registry")
      .select("lifecycle_stage,enabled_for_research,enabled_for_paper,enabled_for_customer,evidence_ref,updated_at")
      .eq("strategy_version", STRATEGY)
      .maybeSingle()
      .retry(false),
    supabase
      .from("luna_strategy_bindings")
      .select("enabled,execution_mode,config,updated_at")
      .eq("strategy_version", STRATEGY)
      .maybeSingle()
      .retry(false),
    supabase
      .from("luna_execution_controls")
      .select("execution_mode,armed,kill_switch,max_daily_loss,max_daily_turnover,max_order_notional,max_orders_per_minute,updated_at")
      .eq("id", true)
      .maybeSingle()
      .retry(false),
    supabase
      .from("luna_paper_live_positions")
      .select("symbol,qty,avg_price,updated_at")
      .eq("experiment_code", PAPER_EXPERIMENT)
      .gt("qty", 0)
      .order("symbol", { ascending: true })
      .retry(false),
    supabase
      .from("luna_strategy_shadow_evidence_v1")
      .select("as_of_date,strategy_version,action,horizon_bars,sample_sessions,signal_bars,signal_count,complete_count,mean_gross_return_pct,mean_after_cost_return_pct,win_rate_pct,win_after_cost_pct,cost_bps,source_basis,execution_model,generated_at")
      .in("strategy_version", [STRATEGY, "luna-th1h-v1.5.0-qualitygate-research"])
      .order("as_of_date", { ascending: false })
      .order("generated_at", { ascending: false })
      .limit(40)
      .retry(false),
    supabase
      .from("luna_sessions")
      .select("id,session_date,status,started_at")
      .eq("session_date", new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Bangkok" }).format(new Date()))
      .eq("strategy_version", STRATEGY)
      .eq("status", "OPEN")
      .order("started_at", { ascending: false })
      .limit(1)
      .maybeSingle()
      .retry(false)
  ]);

  if (reviewsResult.error) {
    console.error("exit review query failed", reviewsResult.error);
    return {
      ok: false,
      public_safe: true,
      partial_data: true,
      view: "exit_reviews",
      generated_at: new Date().toISOString(),
      error: { message: "EXIT_REVIEW_DATA_UNAVAILABLE" },
      reviews: [],
      execution_permitted: false,
      order_created: false
    };
  }

  const allRows = Array.isArray(reviewsResult.data) ? reviewsResult.data : [];
  const asOf = allRows.length ? allRows[0].as_of_bar_end : null;
  const reviews = asOf
    ? allRows.filter((row: any) => row.as_of_bar_end === asOf)
    : [];
  const ageMs = asOf ? Date.now() - Date.parse(String(asOf)) : null;
  const stale = ageMs == null || !Number.isFinite(ageMs) || ageMs > 45 * 60 * 1000 || ageMs < -2_000;
  const runtime = runtimeResult.error ? null : runtimeResult.data ?? null;
  const strategy = strategyResult.error ? null : strategyResult.data ?? null;
  const binding = bindingResult.error ? null : bindingResult.data ?? null;
  const controls = controlsResult.error ? null : controlsResult.data ?? null;
  const config = binding?.config && typeof binding.config === "object" ? binding.config : {};

  const positions = Array.isArray(positionsResult.data) ? positionsResult.data : [];
  const heldSymbols = positions.map((row: any) => String(row.symbol ?? "").toUpperCase()).filter(Boolean);
  const activeSession = activeSessionResult.error ? null : activeSessionResult.data ?? null;
  const nowMs = Date.now();
  const freshStart = new Date(nowMs - 60_000).toISOString();
  const futureEnd = new Date(nowMs + 2_000).toISOString();

  const [quoteCacheResult, marketTicksResult] = await Promise.all([
    heldSymbols.length
      ? supabase
          .from("luna_worker_quote_cache")
          .select("symbol,quote_ts,received_at,provider_source,data_quality,execution_eligible,bid,ask,bid_size,ask_size,raw,updated_at")
          .in("symbol", heldSymbols)
          .order("quote_ts", { ascending: false })
          .retry(false)
      : Promise.resolve({ data: [], error: null }),
    activeSession && heldSymbols.length
      ? supabase
          .from("luna_market_ticks")
          .select("session_id,symbol,ts,source,bid,ask,last,bid_size,ask_size,raw,created_at")
          .eq("session_id", activeSession.id)
          .eq("source", "TOPTRADER_REALTIME")
          .in("symbol", heldSymbols)
          .gte("ts", freshStart)
          .lte("ts", futureEnd)
          .order("ts", { ascending: false })
          .limit(1000)
          .retry(false)
      : Promise.resolve({ data: [], error: null })
  ]);

  const cacheRows = Array.isArray(quoteCacheResult.data) ? quoteCacheResult.data : [];
  const marketTickRows = Array.isArray(marketTicksResult.data) ? marketTicksResult.data : [];
  const cacheBySymbol = new Map<string, any>();
  for (const row of cacheRows) {
    const symbol = String(row.symbol ?? "").toUpperCase();
    if (symbol && !cacheBySymbol.has(symbol)) cacheBySymbol.set(symbol, row);
  }
  const realtimeBySymbol = new Map<string, any>();
  for (const row of marketTickRows) {
    const symbol = String(row.symbol ?? "").toUpperCase();
    if (symbol && !realtimeBySymbol.has(symbol)) realtimeBySymbol.set(symbol, row);
  }

  const quoteProof = positions.map((position: any) => {
    const symbol = String(position.symbol ?? "").toUpperCase();
    const realtimeRow = realtimeBySymbol.get(symbol) ?? null;
    const cacheRow = cacheBySymbol.get(symbol) ?? null;
    const fromRealtime = realtimeRow !== null;
    const row = realtimeRow ?? cacheRow;
    if (!row) {
      return {
        symbol,
        quote_status: "MISSING",
        quote_ts: null,
        quote_age_ms: null,
        provider_source: null,
        data_quality: null,
        execution_eligible: false,
        book_valid: false,
        observation_only: false,
        stale: false,
        source_type: "NONE",
        session_id: activeSession?.id ?? null
      };
    }

    const raw = row.raw && typeof row.raw === "object" ? row.raw : {};
    const quoteTs = fromRealtime ? row.ts ?? null : row.quote_ts ?? null;
    const parsedQuoteTs = quoteTs ? Date.parse(String(quoteTs)) : NaN;
    const quoteAgeMs = Number.isFinite(parsedQuoteTs) ? nowMs - parsedQuoteTs : null;
    const providerSource = fromRealtime
      ? String(raw.provider ?? "TOPTRADER_REALTIME").toUpperCase()
      : String(row.provider_source ?? "").toUpperCase();
    const dataQuality = fromRealtime
      ? String(raw.data_quality ?? "").toUpperCase()
      : String(row.data_quality ?? "").toUpperCase();
    const bookValid = Number(row.bid) > 0
      && Number(row.ask) >= Number(row.bid)
      && Number(row.ask) > 0
      && Number(row.bid_size) > 0
      && Number(row.ask_size) > 0;
    const fresh = quoteAgeMs != null && quoteAgeMs >= -2_000 && quoteAgeMs <= 60_000;
    const verified = fromRealtime
      && row.source === "TOPTRADER_REALTIME"
      && dataQuality === "VERIFIED"
      && raw.verified === true
      && providerSource === "TOPTRADER_PUBLIC_WEBSOCKET";
    const stale = !fresh;
    const quoteStatus = quoteAgeMs == null
      ? "INVALID_TIMESTAMP"
      : quoteAgeMs < -2_000
        ? "FUTURE_TIMESTAMP"
        : quoteAgeMs > 60_000
          ? "STALE"
          : !verified
            ? (fromRealtime ? "UNVERIFIED_REALTIME" : "OBSERVATION_ONLY")
            : !bookValid
              ? "INVALID_BOOK"
              : "VERIFIED_FRESH";

    return {
      symbol,
      quote_status: quoteStatus,
      quote_ts: quoteTs,
      quote_age_ms: quoteAgeMs,
      provider_source: fromRealtime ? "TOPTRADER_REALTIME / " + providerSource : row.provider_source ?? null,
      data_quality: fromRealtime ? dataQuality : row.data_quality ?? null,
      execution_eligible: verified && fresh && bookValid,
      book_valid: bookValid,
      observation_only: !verified,
      stale,
      source_type: fromRealtime ? "CURRENT_SESSION_MARKET_TICK" : "OBSERVATION_CACHE",
      session_id: fromRealtime ? row.session_id ?? activeSession?.id ?? null : null,
      cache_updated_at: fromRealtime ? row.created_at ?? null : row.updated_at ?? null
    };
  });

  const verifiedFreshCount = quoteProof.filter((row: any) => row.quote_status === "VERIFIED_FRESH").length;
  const observationOnlyCount = quoteProof.filter((row: any) => row.observation_only).length;
  const staleQuoteCount = quoteProof.filter((row: any) => row.stale).length;
  const missingQuoteCount = quoteProof.filter((row: any) => row.quote_status === "MISSING").length;
  const invalidBookCount = quoteProof.filter((row: any) => row.quote_status === "INVALID_BOOK").length;
  const unverifiedRealtimeCount = quoteProof.filter((row: any) => row.quote_status === "UNVERIFIED_REALTIME").length;
  const latestQuoteTs = quoteProof
    .filter((row: any) => row.quote_ts)
    .reduce((latest: string | null, row: any) =>
      !latest || Date.parse(String(row.quote_ts)) > Date.parse(latest) ? row.quote_ts : latest, null);
  const latestCacheUpdate = quoteProof
    .filter((row: any) => row.cache_updated_at)
    .reduce((latest: string | null, row: any) =>
      !latest || Date.parse(String(row.cache_updated_at)) > Date.parse(latest) ? row.cache_updated_at : latest, null);
  const allHeldQuotesExecutionReady = positions.length > 0 && verifiedFreshCount === positions.length;

  const evidenceRows = Array.isArray(shadowEvidenceResult.data) ? shadowEvidenceResult.data : [];
  const latestEvidenceDate = evidenceRows.reduce((latest: string | null, row: any) =>
    !latest || String(row.as_of_date) > latest ? String(row.as_of_date) : latest, null);
  const latestEvidence = latestEvidenceDate
    ? evidenceRows.filter((row: any) => String(row.as_of_date) === latestEvidenceDate)
    : [];

  const gateBlockers: string[] = [];
  if (strategyResult.error || strategy?.enabled_for_paper !== true) gateBlockers.push("STRATEGY_NOT_APPROVED_FOR_PAPER");
  if (bindingResult.error || binding?.enabled !== true) gateBlockers.push("STRATEGY_BINDING_DISABLED");
  if (binding?.execution_mode !== "paper") gateBlockers.push("STRATEGY_BINDING_MODE_NOT_PAPER");
  if (config.orders_allowed !== true || config.paper_orders_allowed !== true) gateBlockers.push("PAPER_ORDERS_NOT_ALLOWED_BY_BINDING");
  if (config.live_execution_allowed === true || config.quarantined === true) gateBlockers.push("STRATEGY_QUARANTINED_OR_LIVE_FLAGGED");
  if (runtimeResult.error || runtime?.status !== "RUNNING" || runtime?.paper_only !== true) gateBlockers.push("PAPER_RUNTIME_NOT_RUNNING");
  if (controlsResult.error || controls?.execution_mode !== "paper" || controls?.armed !== false || controls?.kill_switch !== false) gateBlockers.push("GLOBAL_PAPER_CONTROLS_BLOCKED");
  if (positionsResult.error || quoteCacheResult.error || activeSessionResult.error || marketTicksResult.error || (positions.length > 0 && !allHeldQuotesExecutionReady)) gateBlockers.push("HELD_POSITION_VERIFIED_BOOK_COVERAGE_INCOMPLETE");

  const count = (state: string) => reviews.filter((row: any) => row.exit_state === state).length;
  const updatedAt = reviews.reduce((latest: string | null, row: any) =>
    !latest || Date.parse(String(row.updated_at ?? "")) > Date.parse(latest)
      ? row.updated_at ?? latest
      : latest, null);
  const status = !reviews.length
    ? "NO_EXIT_REVIEW"
    : stale
      ? "STALE_RESEARCH_SNAPSHOT"
      : gateBlockers.length
        ? "PAPER_EXECUTION_DISABLED"
        : "EXIT_REVIEW_AVAILABLE";

  return {
    ok: true,
    public_safe: true,
    view: "exit_reviews",
    generated_at: new Date().toISOString(),
    strategy_version: STRATEGY,
    experiment_code: PAPER_EXPERIMENT,
    status,
    as_of_bar_end: asOf,
    updated_at: updatedAt,
    age_ms: ageMs,
    stale,
    stale_after_ms: 45 * 60 * 1000,
    summary: {
      positions_reviewed: reviews.length,
      sell_review: count("SELL_REVIEW"),
      sell_watch: count("SELL_WATCH"),
      hold_trend: count("HOLD_TREND"),
      hold_mixed: count("HOLD_MIXED"),
      blocked_data: count("BLOCKED_DATA")
    },
    strategy_gate: {
      lifecycle_stage: strategy?.lifecycle_stage ?? null,
      enabled_for_paper: strategy?.enabled_for_paper === true,
      quarantine_reason: strategy?.evidence_ref?.quarantine_reason ?? null,
      updated_at: strategy?.updated_at ?? null
    },
    runtime: runtime ? {
      status: runtime.status ?? null,
      paper_only: runtime.paper_only === true,
      last_heartbeat: runtime.last_heartbeat ?? null,
      updated_at: runtime.updated_at ?? null,
      initial_capital: runtime.initial_capital == null ? null : Number(runtime.initial_capital),
      cash: runtime.cash == null ? null : Number(runtime.cash),
      realized_pnl: runtime.realized_pnl == null ? null : Number(runtime.realized_pnl)
    } : null,
    execution_control: controls ? {
      execution_mode: controls.execution_mode ?? null,
      armed: controls.armed === true,
      kill_switch: controls.kill_switch === true,
      max_daily_loss: controls.max_daily_loss == null ? null : Number(controls.max_daily_loss),
      max_daily_turnover: controls.max_daily_turnover == null ? null : Number(controls.max_daily_turnover),
      max_order_notional: controls.max_order_notional == null ? null : Number(controls.max_order_notional),
      max_orders_per_minute: controls.max_orders_per_minute == null ? null : Number(controls.max_orders_per_minute)
    } : null,
    gate_blockers: gateBlockers,
    quote_coverage: {
      positions_count: positions.length,
      cache_rows: cacheBySymbol.size,
      current_session_id: activeSession?.id ?? null,
      current_session_date: activeSession?.session_date ?? null,
      current_session_status: activeSession?.status ?? null,
      market_tick_rows: marketTickRows.length,
      current_session_query_error: activeSessionResult.error ? "CURRENT_SESSION_QUERY_UNAVAILABLE" : null,
      market_tick_query_error: marketTicksResult.error ? "CURRENT_SESSION_TICKS_UNAVAILABLE" : null,
      quote_cache_query_error: quoteCacheResult.error ? "QUOTE_CACHE_UNAVAILABLE" : null,
      verified_fresh_count: verifiedFreshCount,
      observation_only_count: observationOnlyCount,
      stale_count: staleQuoteCount,
      missing_count: missingQuoteCount,
      invalid_book_count: invalidBookCount,
      execution_disabled_count: 0,
      unverified_realtime_count: unverifiedRealtimeCount,
      current_session_market_tick_count: marketTickRows.length,
      all_held_quotes_execution_ready: allHeldQuotesExecutionReady,
      latest_quote_ts: latestQuoteTs,
      latest_cache_update: latestCacheUpdate,
      freshness_limit_ms: 60_000,
      future_tolerance_ms: 2_000,
      note: "Execution-grade requires current-session TOPTRADER_REALTIME with verified marker, fresh timestamp, and valid two-sided depth. REST snapshots remain observation-only."
    },
    quote_symbols: quoteProof,
    shadow_evidence: {
      as_of_date: latestEvidenceDate,
      generated_at: latestEvidence.length
        ? latestEvidence.reduce((latest: string | null, row: any) =>
            !latest || Date.parse(String(row.generated_at)) > Date.parse(latest) ? row.generated_at : latest, null)
        : null,
      evidence_rows: latestEvidence.map((row: any) => ({
        strategy_version: row.strategy_version,
        action: row.action,
        horizon_bars: Number(row.horizon_bars),
        sample_sessions: Number(row.sample_sessions),
        signal_bars: Number(row.signal_bars),
        signal_count: Number(row.signal_count),
        complete_count: Number(row.complete_count),
        mean_gross_return_pct: row.mean_gross_return_pct == null ? null : Number(row.mean_gross_return_pct),
        mean_after_cost_return_pct: row.mean_after_cost_return_pct == null ? null : Number(row.mean_after_cost_return_pct),
        win_rate_pct: row.win_rate_pct == null ? null : Number(row.win_rate_pct),
        win_after_cost_pct: row.win_after_cost_pct == null ? null : Number(row.win_after_cost_pct),
        cost_bps: row.cost_bps == null ? null : Number(row.cost_bps),
        source_basis: row.source_basis ?? null,
        execution_model: row.execution_model ?? null
      })),
      promotion_ready: false,
      note: "Rolling shadow research only. NEXT_BAR_OPEN_TO_HORIZON_CLOSE_OHLC_PROXY is not an executable Bid/Ask fill replay and is not independent OOS/Holdout approval."
    },
    reviews,
    guardrails: {
      paper_only: true,
      execution_permitted: false,
      order_created: false,
      live_execution_allowed: false
    }
  };
}


async function buildStorageStatus() {
  const [storageResult, latestRunResult, stateResult] = await Promise.all([
    supabase.rpc("luna_storage_status_dashboard_v1"),
    supabase
      .from("luna_toptrader_m1_volume_ingest_runs")
      .select("started_at,finished_at,status,symbols_requested,symbols_succeeded,bars_received,bars_upserted,error_count,no_orders_created,execution_permitted")
      .order("started_at", { ascending: false })
      .limit(1)
      .maybeSingle(),
    supabase
      .from("luna_toptrader_m1_volume_state")
      .select("symbol,backfill_complete,last_success_at,last_bar_utc,error_count")
      .limit(1000)
  ]);

  const storage = storageResult.data ?? null;
  const stateRows = Array.isArray(stateResult.data) ? stateResult.data : [];
  const latestTimestamp = (field: "last_success_at" | "last_bar_utc") => {
    const values = stateRows
      .map((row: any) => row?.[field])
      .filter((value: any) => typeof value === "string" && Number.isFinite(Date.parse(value)));
    values.sort((a: string, b: string) => Date.parse(b) - Date.parse(a));
    return values[0] ?? null;
  };

  return {
    ok: Boolean(storage) && !storageResult.error && !stateResult.error,
    public_safe: true,
    view: "storage_status",
    generated_at: new Date().toISOString(),
    storage,
    m1_ingest: {
      latest_run: latestRunResult.data ?? null,
      symbols_total: stateRows.length,
      backfill_complete_symbols: stateRows.filter((row: any) => row.backfill_complete === true).length,
      backfill_incomplete_symbols: stateRows.filter((row: any) => row.backfill_complete !== true).length,
      symbols_with_errors: stateRows.filter((row: any) => Number(row.error_count ?? 0) > 0).length,
      last_success_at: latestTimestamp("last_success_at"),
      latest_bar_utc: latestTimestamp("last_bar_utc"),
      ingestion_blocked_by_storage: storage?.research_writes_allowed !== true,
      diagnostics_complete: !storageResult.error && !latestRunResult.error && !stateResult.error
    },
    guardrails: {
      paper_only: true,
      research_writes_allowed: storage?.research_writes_allowed === true,
      paper_execution_permitted: false,
      paper_operational_writes_allowed: storage?.paper_operational_writes_allowed === true,
      paper_cycle_storage_blocked: storage?.paper_cycle_blocked_by_storage_governor === true,
      live_broker_execution_allowed: false,
      orders_created: false
    }
  };
}

function projectView(view: string, body: any) {
  const common = {
    ok: body?.ok === true,
    public_safe: body?.public_safe ?? true,
    partial_data: Boolean(body?.partial_data),
    generated_at: body?.generated_at ?? null,
    strategy_version: body?.strategy_version ?? STRATEGY,
    as_of_date: body?.as_of_date ?? null,
  };
  if (view === "runtime_status") {
    const feedAgeMs = typeof body?.market_feed?.latest_age_ms === "number"
      ? body.market_feed.latest_age_ms
      : null;
    const feedSource = String(body?.market_feed?.latest_source ?? "");
    const recentVerifiedFeed = feedSource === "TOPTRADER_REALTIME"
      && feedAgeMs !== null
      && Number.isFinite(feedAgeMs)
      && feedAgeMs >= 0
      && feedAgeMs <= 30000;
    // The feed projection must include the health object consumed by Mission Control.
    // "LIVE" here means fresh verified market ingestion; it does not grant order authority.
    const runtime = body?.runtime ?? {
      state: recentVerifiedFeed
        ? "LIVE"
        : (body?.executor?.status === "MONITORING_MARKET_CLOSED"
          || !Array.isArray(body?.sessions)
          || body.sessions.length === 0
          ? "NO_OPEN_SESSION"
          : "DEGRADED"),
      latest_age_ms: feedAgeMs,
      ticks_30s: recentVerifiedFeed ? 1 : 0,
      strategy_version: body?.strategy_version ?? STRATEGY,
      latest_source: feedSource || null,
      session: Array.isArray(body?.sessions) ? body.sessions[0] ?? null : null,
      last_heartbeat: body?.executor?.last_heartbeat ?? body?.paper_live?.last_heartbeat ?? null
    };
    return {
      ...common,
      view,
      status: resolveRuntimeStatus(body),
      runtime,
      runtime_status: body?.paper_live ?? null,
      paper_live: body?.paper_live ?? null,
      system_readiness: body?.system_readiness ?? null,
      portfolio: body?.portfolio ?? null,
      market_feed: body?.market_feed ?? null,
      execution_control: body?.execution_control ?? null,
      counts: body?.counts ?? {},
      orders: body?.orders ?? [],
      fills: body?.fills ?? [],
      positions: body?.positions ?? [],
      errors: body?.errors ?? [],
    };
  }
  if (view === "shadow_status") {
    const decisions = Array.isArray(body?.decision_audit) ? body.decision_audit : [];
    return {
      ...common,
      view,
      status: body?.observer_readiness?.promotion_status ?? body?.signal_state?.status ?? (decisions.length ? "DECISIONS_PRESENT" : "NO_CANDIDATES"),
      observer_readiness: body?.observer_readiness ?? null,
      shadow_status: body?.signal_state ?? null,
      signal_state: body?.signal_state ?? null,
      signals: body?.signals ?? [],
      decision_audit: decisions,
      latest_bar_end: decisions[0]?.bar_end ?? null,
      counts: body?.counts ?? {},
      market_feed: body?.market_feed ?? null,
      universe_coverage: body?.universe_coverage ?? null,
    };
  }
  if (view === "latest_control") {
    return {
      ...common,
      view,
      status: body?.system_readiness?.status ?? "UNKNOWN",
      latest_control: body?.execution_control ?? null,
      execution_control: body?.execution_control ?? null,
      system_readiness: body?.system_readiness ?? null,
      blockers: body?.system_readiness?.blockers ?? [],
      market_feed: body?.market_feed ?? null,
      universe_coverage: body?.universe_coverage ?? null,
      paper_live: body?.paper_live ?? null,
    };
  }
  return body;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return json({ ok: true });
  let view = "dashboard";
  try {
    const u = new URL(req.url);
    view = u.searchParams.get("view") || "dashboard";
    const supportedViews = ["dashboard", "feed", "runtime_status", "shadow_status", "latest_control", "universe", "profit_history", "quality_shadow", "exit_reviews", "storage_status"];
    if (!supportedViews.includes(view)) {
      return json({ ok: false, error: { message: "VIEW_NOT_AVAILABLE", view } }, 404);
    }
    if (!allowRequest(req)) return json({ ok: false, error: { message: "PUBLIC_RATE_LIMITED" } }, 429);
    if (AUTH_REQUIRED_VIEWS.has(view)) {
      const authResponse = await authorizePrivateView(req);
      if (authResponse) return authResponse;
    }
    if (view === "universe") return json(await buildUniverseView(u.searchParams));
    if (view === "exit_reviews") return json(await buildExitReviewView());
    if (view === "storage_status") return json(await buildStorageStatus());
    if (view === "profit_history") {
      const now = Date.now();
      if (profitHistoryCache && now - profitHistoryCache.at < SLOW_VIEW_CACHE_TTL_MS) {
        return json(profitHistoryCache.body, 200, { "X-LUNA-Cache": "hit", "X-LUNA-View": view });
      }
      if (profitHistoryInFlight) {
        const body = await profitHistoryInFlight;
        return json(body, 200, { "X-LUNA-Cache": "inflight", "X-LUNA-View": view });
      }
      const pending = buildProfitHistory();
      profitHistoryInFlight = pending;
      try {
        const body = await pending;
        profitHistoryCache = { at: Date.now(), body };
        return json(body, 200, { "X-LUNA-Cache": "fresh", "X-LUNA-View": view });
      } finally {
        profitHistoryInFlight = null;
      }
    }
    if (view === "quality_shadow") {
      const now = Date.now();
      if (qualityShadowCache && now - qualityShadowCache.at < SLOW_VIEW_CACHE_TTL_MS) {
        return json(qualityShadowCache.body, 200, { "X-LUNA-Cache": "hit", "X-LUNA-View": view });
      }
      if (qualityShadowInFlight) {
        const body = await qualityShadowInFlight;
        return json(body, 200, { "X-LUNA-Cache": "inflight", "X-LUNA-View": view });
      }
      const pending = buildQualityShadow();
      qualityShadowInFlight = pending;
      try {
        const body = await pending;
        qualityShadowCache = { at: Date.now(), body };
        return json(body, 200, { "X-LUNA-Cache": "fresh", "X-LUNA-View": view });
      } finally {
        qualityShadowInFlight = null;
      }
    }

    let body: any;
    let cacheStatus = "fresh";
    const now = Date.now();
    if (cache && now - cache.at < CACHE_TTL_MS) {
      body = cache.body;
      cacheStatus = "hit";
    } else if (inFlight) {
      body = await inFlight;
      cacheStatus = "inflight";
    } else {
      inFlight = buildFeed();
      try {
        body = await inFlight;
        cache = { at: Date.now(), body };
      } finally {
        inFlight = null;
      }
    }
    return json(projectView(view, body), 200, { "X-LUNA-Cache": cacheStatus, "X-LUNA-View": view });
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    const feedBackedViews = new Set(["dashboard", "feed", "runtime_status", "shadow_status", "latest_control"]);
    if (feedBackedViews.has(view) && cache && Date.now() - cache.at < STALE_MAX_MS) {
      const staleBody = {
        ...cache.body,
        ok: true,
        partial_data: true,
        stale_fallback: true,
        transport_warning: "UPSTREAM_ERROR",
        served_at: new Date().toISOString()
      };
      return json(projectView(view, staleBody), 200, { "X-LUNA-Cache": "stale-fallback", "X-LUNA-View": view });
    }
    return json({ ok: false, error: { message: reason || "MARKET_API_UNAVAILABLE" }, view }, 504);
  }
});
