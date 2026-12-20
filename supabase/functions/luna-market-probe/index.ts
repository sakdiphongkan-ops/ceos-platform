import { createClient } from "npm:@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SECRET_KEYS = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}");
const SERVICE_KEY = SECRET_KEYS["default"] ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const supabase = createClient(SUPABASE_URL, SERVICE_KEY);

const cors = {
  "Content-Type": "application/json",
  "Access-Control-Allow-Origin": "https://luna.floot.app",
  "Access-Control-Allow-Headers": "content-type, x-luna-agent",
};

function out(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: cors });
}

function normalizeSymbol(s: string) {
  return (s || "").trim().toUpperCase();
}

async function sha256(value: string) {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, "0")).join("");
}

async function isAgent(req: Request) {
  const token = req.headers.get("x-luna-agent");
  if(!token)return false;
  const hash=await sha256(token);
  const {data,error}=await supabase.from("private.luna_agent_credentials").select("credential_id").eq("sha256_hash",hash).eq("enabled",true).limit(1);
  return !error && !!data?.length;
}

async function fetchSet(symbol: string, period: string, accumulated: boolean) {
  const url = `https://www.set.or.th/api/set/stock/${encodeURIComponent(symbol)}/chart-quotation?period=${encodeURIComponent(period)}&accumulated=${accumulated ? "true" : "false"}`;
  const referer = `https://www.set.or.th/en/market/product/stock/quote/${encodeURIComponent(symbol)}/price`;
  const res = await fetch(url, {
    headers: {
      "accept": "application/json, text/plain, */*",
      "referer": referer,
      "origin": "https://www.set.or.th",
      "user-agent": "Mozilla/5.0",
      "sec-fetch-site": "same-origin",
      "sec-fetch-mode": "cors",
      "sec-fetch-dest": "empty",
    },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`SET HTTP ${res.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return out({ ok: true });
  try {
    if (!(await isAgent(req))) return out({ ok: false, error: "unauthorized" }, 401);
    const rate = await supabase.rpc("luna_security_rate_limit", {
      p_bucket_key: "market-probe:" + await sha256(req.headers.get("x-luna-agent") ?? ""),
      p_limit: 60,
      p_window_seconds: 60
    });
    if (rate.error) return out({ ok: false, error: "SECURITY_RATE_LIMIT_UNAVAILABLE" }, 503);
    if (rate.data?.allowed === false) return out({ ok: false, error: "SECURITY_RATE_LIMITED" }, 429);
    const url = new URL(req.url);
    const symbol = normalizeSymbol(url.searchParams.get("symbol") || "");
    const period = url.searchParams.get("period") || "1Y";
    const accumulated = (url.searchParams.get("accumulated") || "false") === "true";

    if (!symbol) return out({ ok: false, error: "symbol required" }, 400);
    if (!["1D", "5D", "1M", "3M", "6M", "1Y", "3Y", "5Y", "MAX"].includes(period)) {
      return out({ ok: false, error: "invalid period" }, 400);
    }

    const raw = await fetchSet(symbol, period, accumulated);
    const quotations = Array.isArray(raw?.quotations) ? raw.quotations : [];

    return out({
      ok: true,
      source: "SET",
      symbol,
      period,
      prior: raw?.prior ?? null,
      intermissions: raw?.intermissions ?? [],
      quotation_count: quotations.length,
      quotations,
    });
  } catch (e) {
    return out({ ok: false, error: "UPSTREAM_SET_UNAVAILABLE" }, 502);
  }
});