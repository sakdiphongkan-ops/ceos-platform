import { createClient } from "npm:@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const supabase = createClient(SUPABASE_URL, SERVICE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});
const cors = {
  "Content-Type": "application/json",
  "Cache-Control": "no-store",
  "Access-Control-Allow-Origin": "https://luna.floot.app",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-luna-scheduler",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: cors });

async function authorized(req: Request) {
  const token = req.headers.get("x-luna-scheduler") ?? "";
  if (!token) return false;
  const result = await supabase.rpc("luna_validate_scheduler_token", { p_token: token });
  return !result.error && result.data === true;
}

function isoFromEpoch(value: unknown): string | null {
  if (value == null || value === "") return null;
  const n = Number(value);
  const d = Number.isFinite(n) ? new Date(n > 1e12 ? n : n * 1000) : new Date(String(value));
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

async function probe(symbolsInput: unknown[]) {
  const symbols = [...new Set(symbolsInput.map(s => String(s).trim().toUpperCase())
    .filter(s => /^[A-Z0-9._&-]{1,20}$/.test(s)))].slice(0, 10);
  if (symbols.length === 0) throw new Error("EMPTY_SYMBOL_LIST");
  const url = "wss://ws.toptrader.co.th/market?symbols=" + encodeURIComponent(symbols.join(","));
  const seen: Record<string, { tick: number; book: number; lastTickAt: string | null; lastBookAt: string | null; tickIsTrade: boolean | null; bookLevels: number }> = {};
  for (const symbol of symbols) seen[symbol] = { tick: 0, book: 0, lastTickAt: null, lastBookAt: null, tickIsTrade: null, bookLevels: 0 };
  const startedAt = new Date().toISOString();
  let opened = false;
  let frames = 0;
  const errors: string[] = [];
  const sampleFrames: Array<Record<string, unknown>> = [];
  const result = await new Promise<Record<string, unknown>>((resolve) => {
    let done = false;
    let socket: WebSocket | null = null;
    const finish = (status: string) => {
      if (done) return;
      done = true;
      try { socket?.close(); } catch { /* no-op */ }
      const tickSymbols = Object.entries(seen).filter(([, v]) => v.tick > 0).map(([s]) => s);
      const bookSymbols = Object.entries(seen).filter(([, v]) => v.book > 0).map(([s]) => s);
      resolve({
        ok: true,
        status,
        no_database_writes: true,
        no_orders_created: true,
        source: "TOPTRADER_PUBLIC_WEBSOCKET",
        websocket_url_host: "ws.toptrader.co.th",
        started_at: startedAt,
        finished_at: new Date().toISOString(),
        opened,
        requested_symbols: symbols,
        frames_received: frames,
        tick_symbols_received: tickSymbols,
        book_symbols_received: bookSymbols,
        symbol_observations: seen,
        sample_frames: sampleFrames.slice(0, 8),
        errors: errors.slice(0, 6),
        interpretation: "A connection test only. Market readiness requires fresh tick and book event timestamps during an actual SET session; this probe never authorizes execution.",
      });
    };
    const timer = setTimeout(() => finish(opened ? "CONNECTED_PROBE_TIMEOUT" : "CONNECT_TIMEOUT"), 9000);
    try {
      socket = new WebSocket(url);
      socket.onopen = () => {
        opened = true;
        try { socket?.send(JSON.stringify({ action: "subscribe", symbols })); } catch (e) { errors.push("SUBSCRIBE_SEND_FAILED:" + String(e).slice(0, 120)); }
      };
      socket.onmessage = (event) => {
        frames++;
        if (frames > 500) { clearTimeout(timer); finish("FRAME_LIMIT_REACHED"); return; }
        try {
          const parsed = JSON.parse(String(event.data));
          const rows = Array.isArray(parsed) ? parsed : [parsed];
          for (const frame of rows) {
            const type = String(frame?.type ?? "").toLowerCase();
            const payload = frame?.data ?? frame;
            const symbol = String(payload?.symbol ?? frame?.symbol ?? "").toUpperCase();
            if (!seen[symbol]) continue;
            if (type === "tick" || (payload?.bid != null && payload?.ask != null && payload?.datetime != null)) {
              seen[symbol].tick++;
              seen[symbol].lastTickAt = isoFromEpoch(payload.datetime);
              seen[symbol].tickIsTrade = typeof payload.isTrade === "boolean" ? payload.isTrade : null;
            }
            if (type === "book" || Array.isArray(payload?.book)) {
              seen[symbol].book++;
              seen[symbol].lastBookAt = isoFromEpoch(payload.datetime);
              seen[symbol].bookLevels = Array.isArray(payload?.book) ? payload.book.length : 0;
            }
            if (sampleFrames.length < 8) {
              sampleFrames.push({
                type,
                symbol,
                datetime: payload?.datetime ?? null,
                event_timestamp_utc: isoFromEpoch(payload?.datetime),
                isTrade: payload?.isTrade ?? null,
                book_levels: Array.isArray(payload?.book) ? payload.book.length : null,
              });
            }
          }
        } catch {
          if (errors.length < 6) errors.push("NON_JSON_FRAME");
        }
      };
      socket.onerror = () => { errors.push("WEBSOCKET_ERROR"); clearTimeout(timer); finish("WEBSOCKET_ERROR"); };
      socket.onclose = (event) => {
        if (!done) {
          errors.push("WEBSOCKET_CLOSED:" + event.code);
          clearTimeout(timer);
          finish("WEBSOCKET_CLOSED");
        }
      };
    } catch (e) {
      clearTimeout(timer);
      errors.push("CONNECT_EXCEPTION:" + String(e).slice(0, 160));
      finish("CONNECT_EXCEPTION");
    }
  });
  return result;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return json({ ok: true });
  if (req.method !== "POST") return json({ ok: false, error: "METHOD_NOT_ALLOWED" }, 405);
  if (!(await authorized(req))) return json({ ok: false, error: "UNAUTHORIZED_SCHEDULER" }, 401);
  const body = await req.json().catch(() => ({}));
  try {
    return json(await probe(Array.isArray(body.symbols) ? body.symbols : ["PTT", "KBANK", "AOT", "ADVANC"]));
  } catch (e) {
    return json({ ok: false, no_database_writes: true, error: e instanceof Error ? e.message : String(e) }, 400);
  }
});