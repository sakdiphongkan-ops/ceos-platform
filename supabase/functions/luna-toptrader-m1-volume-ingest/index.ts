import { createClient } from "npm:@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const supabase = createClient(SUPABASE_URL, SERVICE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const API = "https://api.toptrader.co.th/v1/market/chart";
const SOURCE = "TOPTRADER_M1_REAL_VOLUME";
const MAX_SYMBOLS_PER_RUN = 20;
const FETCH_CONCURRENCY = 3;
const UPSERT_BATCH_SIZE = 500;
const BACKFILL_CHUNK_SECONDS = 3 * 24 * 60 * 60;
const MAX_RANGE_SECONDS = 7 * 24 * 60 * 60;
const RETRY_DELAY_SECONDS = 5 * 60;
const REFRESH_DELAY_SECONDS = 16 * 60;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
});

function utcDayStart(epochMs: number): number {
  const d = new Date(epochMs);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) / 1000;
}
function asIso(sec: number): string { return new Date(sec * 1000).toISOString(); }
function toNum(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}
function shortCode(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e);
  return raw.replace(/[^A-Z0-9_:-]/gi, "_").slice(0, 120) || "UNKNOWN_ERROR";
}

function localParts(d = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Bangkok",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(d);
  const get = (name: string) => parts.find((p) => p.type === name)?.value ?? "";
  return { weekday: get("weekday"), hour: Number(get("hour")), minute: Number(get("minute")) };
}
function tradeDate() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Bangkok", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date());
}
async function inMarketWindow() {
  const p = localParts();
  const weekday = ["Mon", "Tue", "Wed", "Thu", "Fri"].includes(p.weekday);
  const m = p.hour * 60 + p.minute;
  const open = weekday && ((m >= 595 && m < 750) || (m >= 835 && m < 990));
  if (!open) return false;
  const calendar = await supabase.rpc("luna_is_set_trading_day", { p_trade_date: tradeDate() });
  return !calendar.error && calendar.data === true;
}
async function authorized(req: Request) {
  const token = req.headers.get("x-luna-scheduler") ?? "";
  if (!token) return false;
  const result = await supabase.rpc("luna_validate_scheduler_token", { p_token: token });
  return !result.error && result.data === true;
}

async function getChart(symbol: string, fromSec: number, toSec: number, depth = 0): Promise<any[]> {
  if (toSec < fromSec) return [];
  if (toSec - fromSec > MAX_RANGE_SECONDS) throw new Error("CHART_RANGE_EXCEEDS_7_DAYS");
  const params = new URLSearchParams({
    symbol,
    from: String(Math.floor(fromSec)),
    to: String(Math.floor(toSec)),
    data: "dohlctvs",
  });
  let parsed: any = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    const response = await fetch(API + "?" + params.toString(), {
      headers: { "accept": "application/json", "user-agent": "LUNA-research-m1-volume/1.0" },
      signal: AbortSignal.timeout(25_000),
    });
    const body = await response.text();
    if (!response.ok) {
      if (attempt < 2 && [429, 502, 503, 504].includes(response.status)) {
        const retryHeader = Number(response.headers.get("Retry-After") ?? "0");
        const exponentialMs = Math.min(6_000, 750 * (2 ** attempt));
        const retryAfterMs = Number.isFinite(retryHeader) && retryHeader > 0
          ? Math.min(8_000, retryHeader * 1_000) : 0;
        const jitterMs = Math.floor(Math.random() * 250);
        const waitMs = Math.max(exponentialMs, retryAfterMs) + jitterMs;
        await new Promise((resolve) => setTimeout(resolve, waitMs));
        continue;
      }
      throw new Error("TOPTRADER_HTTP_" + response.status);
    }
    try { parsed = JSON.parse(body); } catch { throw new Error("TOPTRADER_INVALID_JSON"); }
    if (String(parsed?.status ?? "").toLowerCase() !== "ok") {
      throw new Error("TOPTRADER_STATUS_" + String(parsed?.status ?? "MISSING"));
    }
    break;
  }
  if (!parsed) throw new Error("TOPTRADER_RETRY_EXHAUSTED");
  const bars = parsed.answer ?? parsed.data;
  if (!Array.isArray(bars)) throw new Error("TOPTRADER_INVALID_CHART_SHAPE");

  // The endpoint can return a bounded response. If it reaches the MCP-documented
  // 1,000-row ceiling, split the range rather than silently accepting a truncated set.
  if (bars.length >= 1_000) {
    if (depth >= 4 || toSec - fromSec <= 3_600) throw new Error("CHART_RESULT_LIMIT_UNRESOLVED");
    const mid = Math.floor((fromSec + toSec) / 2);
    // Keep recursive range splits sequential so one symbol cannot multiply the
    // per-run request concurrency during provider throttling.
    const left = await getChart(symbol, fromSec, mid, depth + 1);
    const right = await getChart(symbol, mid + 1, toSec, depth + 1);
    return [...left, ...right];
  }
  return bars;
}

function validBar(row: any, symbol: string, market: string, fromSec: number, toSec: number, fetchedAt: string) {
  const epoch = toNum(row?.datetime);
  const open = toNum(row?.open);
  const high = toNum(row?.high);
  const low = toNum(row?.low);
  const close = toNum(row?.close);
  const tickVolume = toNum(row?.tickVolume);
  const realVolume = toNum(row?.realVolume);
  const spread = toNum(row?.spread);
  if (epoch === null || !Number.isInteger(epoch) || epoch <= 0) return null;
  if (epoch < fromSec - 60 || epoch > toSec + 60 || epoch % 60 !== 0) return null;
  if (epoch + 60 > Math.floor(Date.now() / 1000) - 5) return null; // closed M1 bars only
  if ([open, high, low, close].some((x) => x === null || x <= 0)) return null;
  if (high! < Math.max(open!, close!, low!) || low! > Math.min(open!, close!, high!)) return null;
  if (tickVolume !== null && tickVolume < 0) return null;
  if (realVolume !== null && realVolume < 0) return null;
  if (spread !== null && spread < 0) return null;
  return {
    symbol,
    market,
    bar_start_utc: asIso(epoch),
    open,
    high,
    low,
    close,
    tick_volume: tickVolume,
    real_volume_lots: realVolume,
    spread,
    volume_unit: "STANDARD_LOTS",
    quality_status: realVolume !== null && tickVolume !== null ? "PROVIDER_FIELDS_PRESENT" : "PROVIDER_VOLUME_PARTIAL",
    source: SOURCE,
    fetched_at: fetchedAt,
  };
}

async function mapLimit<T, R>(items: T[], concurrency: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const i = cursor++;
      if (i >= items.length) return;
      results[i] = await worker(items[i]);
    }
  });
  await Promise.all(runners);
  return results;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return json({ ok: true });
  if (req.method !== "POST") return json({ ok: false, error: "METHOD_NOT_ALLOWED" }, 405);
  if (!(await authorized(req))) return json({ ok: false, error: "UNAUTHORIZED_SCHEDULER" }, 401);

  const body = await req.json().catch(() => ({}));
  const nowMs = Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const fetchedAt = new Date(nowMs).toISOString();

  // Read-only live-data probe for validating TopTrader's M1/realVolume contract.
  if (body?.probe_only === true) {
    const requested = String(body.symbol ?? "PTT").trim().toUpperCase();
    if (!/^[A-Z0-9._&-]{1,20}$/.test(requested)) return json({ ok: false, error: "INVALID_SYMBOL" }, 400);
    const symbolCheck = await supabase.from("luna_universe").select("symbol,market").eq("symbol", requested).eq("is_active", true).maybeSingle();
    if (symbolCheck.error || !symbolCheck.data) return json({ ok: false, error: "SYMBOL_NOT_IN_ACTIVE_UNIVERSE" }, 404);
    const toSec = Math.floor(nowSec / 60) * 60 - 60;
    const fromSec = utcDayStart(nowMs - 24 * 60 * 60 * 1000);
    try {
      const bars = await getChart(requested, fromSec, toSec);
      const valid = bars.map((b) => validBar(b, requested, symbolCheck.data.market, fromSec, toSec, fetchedAt)).filter(Boolean);
      return json({
        ok: true, status: "READ_ONLY_PROBE",
        source: "TOPTRADER_PUBLIC_M1_CHART",
        symbol: requested,
        from_utc: asIso(fromSec),
        to_utc: asIso(toSec),
        returned_bars: bars.length,
        valid_closed_bars: valid.length,
        volume_unit: "STANDARD_LOTS",
        real_volume_present: valid.filter((b: any) => b.real_volume_lots !== null).length,
        tick_volume_present: valid.filter((b: any) => b.tick_volume !== null).length,
        sample_first: valid.slice(0, 2),
        sample_last: valid.slice(-3),
        database_writes: false,
        orders_created: false,
        execution_permitted: false,
      });
    } catch (e) {
      return json({ ok: false, status: "READ_ONLY_PROBE_FAILED", error: shortCode(e), database_writes: false }, 502);
    }
  }

  if (!(await inMarketWindow())) {
    return json({
      ok: true, status: "OUTSIDE_MARKET_WINDOW",
      source: SOURCE, database_writes: false, no_orders_created: true,
      execution_permitted: false, generated_at: fetchedAt,
    });
  }

  const runInsert = await supabase.from("luna_toptrader_m1_volume_ingest_runs")
    .insert({ status: "RUNNING" }).select("id").single();
  if (runInsert.error || !runInsert.data?.id) {
    return json({ ok: false, error: "RUN_AUDIT_INSERT_FAILED", detail: runInsert.error?.message ?? null }, 503);
  }
  const runId = runInsert.data.id;

  try {
    const universe = await supabase.from("luna_universe")
      .select("symbol,market").eq("is_active", true).order("symbol").limit(1_000);
    if (universe.error || !universe.data?.length) throw new Error("ACTIVE_UNIVERSE_QUERY_FAILED");

    const dayStart = utcDayStart(nowMs);
    const backfillEnd = asIso(dayStart);
    const backfillStart = asIso(dayStart - 30 * 24 * 60 * 60);
    const seeds = universe.data.map((row: any) => ({
      symbol: String(row.symbol).trim().toUpperCase(),
      market: String(row.market),
      backfill_cursor_utc: backfillStart,
      backfill_end_utc: backfillEnd,
      backfill_complete: false,
      next_attempt_at: fetchedAt,
    }));
    for (let i = 0; i < seeds.length; i += 500) {
      const seeded = await supabase.from("luna_toptrader_m1_volume_state")
        .upsert(seeds.slice(i, i + 500), { onConflict: "symbol", ignoreDuplicates: true });
      if (seeded.error) throw new Error("STATE_INITIALIZE_FAILED");
    }

    const due = await supabase.from("luna_toptrader_m1_volume_state")
      .select("symbol,market,backfill_cursor_utc,backfill_end_utc,backfill_complete,last_fetch_to_utc,last_bar_utc,error_count")
      .lte("next_attempt_at", fetchedAt)
      .order("next_attempt_at", { ascending: true })
      .order("symbol", { ascending: true })
      .limit(MAX_SYMBOLS_PER_RUN);
    if (due.error) throw new Error("DUE_QUEUE_QUERY_FAILED");
    if (!due.data?.length) {
      await supabase.from("luna_toptrader_m1_volume_ingest_runs")
        .update({ status: "COMPLETED", finished_at: new Date().toISOString() }).eq("id", runId);
      return json({ ok: true, status: "NO_DUE_SYMBOLS", symbols_requested: 0, no_orders_created: true, execution_permitted: false });
    }

    const processed = await mapLimit(due.data, FETCH_CONCURRENCY, async (state: any) => {
      try {
        let fromSec: number;
        let toSec: number;
        let nextCursor = state.backfill_cursor_utc;
        let nextBackfillComplete = state.backfill_complete === true;
        if (!nextBackfillComplete) {
          fromSec = Math.floor(Date.parse(state.backfill_cursor_utc) / 1000);
          const endSec = Math.floor(Date.parse(state.backfill_end_utc) / 1000);
          toSec = Math.min(fromSec + BACKFILL_CHUNK_SECONDS, endSec);
          nextCursor = asIso(toSec);
          nextBackfillComplete = toSec >= endSec;
        } else {
          toSec = Math.floor(nowSec / 60) * 60 - 60;
          const previousTo = state.last_fetch_to_utc
            ? Math.floor(Date.parse(state.last_fetch_to_utc) / 1000)
            : Math.floor(Date.parse(state.backfill_end_utc) / 1000);
          fromSec = Math.max(previousTo - 120, nowSec - 6 * 24 * 60 * 60);
          fromSec = Math.floor(fromSec / 60) * 60;
        }
        if (toSec - fromSec > MAX_RANGE_SECONDS) throw new Error("CHART_RANGE_EXCEEDS_7_DAYS");
        const rawBars = await getChart(state.symbol, fromSec, toSec);
        const deduped = new Map<string, any>();
        for (const raw of rawBars) {
          const row = validBar(raw, state.symbol, state.market, fromSec, toSec, fetchedAt);
          if (row) deduped.set(row.bar_start_utc, row);
        }
        const rows = [...deduped.values()];
        const lastBar = rows.reduce((latest: string | null, row: any) =>
          latest === null || row.bar_start_utc > latest ? row.bar_start_utc : latest, null);
        return {
          ok: true,
          symbol: state.symbol,
          rows,
          stateUpdate: {
            symbol: state.symbol,
            market: state.market,
            backfill_cursor_utc: nextCursor,
            backfill_end_utc: state.backfill_end_utc,
            backfill_complete: nextBackfillComplete,
            last_fetch_to_utc: asIso(toSec),
            last_bar_utc: lastBar ?? state.last_bar_utc,
            last_success_at: fetchedAt,
            next_attempt_at: asIso(nowSec + REFRESH_DELAY_SECONDS),
            error_count: 0,
            last_error_code: null,
            updated_at: fetchedAt,
          },
        };
      } catch (e) {
        return {
          ok: false,
          symbol: state.symbol,
          rows: [],
          error: shortCode(e),
          stateUpdate: {
            symbol: state.symbol,
            market: state.market,
            backfill_cursor_utc: state.backfill_cursor_utc,
            backfill_end_utc: state.backfill_end_utc,
            backfill_complete: state.backfill_complete,
            last_fetch_to_utc: state.last_fetch_to_utc,
            last_bar_utc: state.last_bar_utc,
            last_success_at: null,
            next_attempt_at: asIso(nowSec + RETRY_DELAY_SECONDS),
            error_count: Number(state.error_count ?? 0) + 1,
            last_error_code: shortCode(e),
            updated_at: fetchedAt,
          },
        };
      }
    });

    const successes = processed.filter((x: any) => x.ok);
    const failures = processed.filter((x: any) => !x.ok);
    const allRows = successes.flatMap((x: any) => x.rows);
    for (let i = 0; i < allRows.length; i += UPSERT_BATCH_SIZE) {
      const result = await supabase.from("luna_toptrader_m1_volume_bars")
        .upsert(allRows.slice(i, i + UPSERT_BATCH_SIZE), { onConflict: "symbol,bar_start_utc" });
      if (result.error) throw new Error("M1_BARS_UPSERT_FAILED_" + result.error.code);
    }

    const stateUpdates = processed.map((x: any) => x.stateUpdate);
    const stateWrite = await supabase.from("luna_toptrader_m1_volume_state")
      .upsert(stateUpdates, { onConflict: "symbol" });
    if (stateWrite.error) throw new Error("STATE_UPDATE_FAILED");

    const errors = failures.slice(0, 30).map((x: any) => ({ symbol: x.symbol, code: x.error }));
    const status = failures.length === 0 ? "COMPLETED" : (successes.length > 0 ? "PARTIAL" : "FAILED");
    await supabase.from("luna_toptrader_m1_volume_ingest_runs").update({
      status,
      finished_at: new Date().toISOString(),
      symbols_requested: due.data.length,
      symbols_succeeded: successes.length,
      bars_received: allRows.length,
      bars_upserted: allRows.length,
      error_count: failures.length,
      errors,
    }).eq("id", runId);

    return json({
      ok: successes.length > 0,
      status,
      run_id: runId,
      source: SOURCE,
      symbols_requested: due.data.length,
      symbols_succeeded: successes.length,
      symbols_failed: failures.length,
      bars_received: allRows.length,
      bars_upserted: allRows.length,
      backfill_incomplete_symbols: successes.filter((x: any) => !x.stateUpdate.backfill_complete).length,
      provider_fields_present_bars: allRows.filter((x: any) => x.quality_status === "PROVIDER_FIELDS_PRESENT").length,
      provider_volume_partial_bars: allRows.filter((x: any) => x.quality_status === "PROVIDER_VOLUME_PARTIAL").length,
      error_sample: errors,
      no_orders_created: true,
      execution_permitted: false,
      runtime_activated: false,
      generated_at: new Date().toISOString(),
    });
  } catch (e) {
    await supabase.from("luna_toptrader_m1_volume_ingest_runs").update({
      status: "FAILED",
      finished_at: new Date().toISOString(),
      error_count: 1,
      errors: [{ code: shortCode(e) }],
    }).eq("id", runId);
    return json({
      ok: false, status: "INGEST_FAILED", run_id: runId, error: shortCode(e),
      no_orders_created: true, execution_permitted: false, generated_at: new Date().toISOString(),
    }, 500);
  }
});
