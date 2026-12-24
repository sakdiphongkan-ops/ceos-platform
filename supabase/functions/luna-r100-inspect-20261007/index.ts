import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

const url = Deno.env.get("SUPABASE_URL");
const keys = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}");
const serviceKey = keys.default ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
if (!url || !serviceKey) throw new Error("SERVER_CREDENTIALS_MISSING");

const db = createClient(url, serviceKey, {
  auth: { persistSession: false, autoRefreshToken: false },
});
const headers = {
  "content-type": "application/json",
  "cache-control": "no-store, no-cache, must-revalidate",
  "x-content-type-options": "nosniff",
  "access-control-allow-origin": "https://luna.floot.app",
  "access-control-allow-methods": "GET,OPTIONS",
  "access-control-allow-headers": "content-type,x-luna-agent",
  "vary": "Origin",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers });

async function sha256(value: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function authorized(req: Request) {
  const token = req.headers.get("x-luna-agent") ?? "";
  if (!token) return false;
  const hash = await sha256(token);
  const { data, error } = await db
    .from("private.luna_agent_credentials")
    .select("credential_id")
    .eq("sha256_hash", hash)
    .eq("enabled", true)
    .eq("credential_scope", "general")
    .limit(1);
  if (error || !data?.length) return false;

  const rate = await db.rpc("luna_security_rate_limit", {
    p_bucket_key: "r100-inspect:" + hash,
    p_limit: 30,
    p_window_seconds: 60,
  });
  return !rate.error && rate.data?.allowed === true;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers });
  if (req.method !== "GET") return json({ ok: false, error: "METHOD_NOT_ALLOWED" }, 405);
  if (!(await authorized(req))) return json({ ok: false, error: "UNAUTHORIZED" }, 401);

  const u = new URL(req.url);
  if (u.searchParams.get("view") !== "stored") return json({ ok: false, error: "BAD_VIEW" }, 400);
  const rawId = u.searchParams.get("id") ?? "";
  if (!/^\d{1,10}$/.test(rawId)) return json({ ok: false, error: "INVALID_ID" }, 400);
  const id = Number(rawId);
  if (!Number.isSafeInteger(id) || id <= 0) return json({ ok: false, error: "INVALID_ID" }, 400);

  const { data, error } = await db
    .from("luna_research_formula_returns_v2")
    .select("formula_id,month_end,gross_return,turnover,net_return,selected_count")
    .eq("formula_id", id)
    .order("month_end", { ascending: true })
    .limit(240);
  if (error) return json({ ok: false, error: "INSPECTION_QUERY_FAILED" }, 500);
  return json({ ok: true, count: data?.length ?? 0, data: data ?? [] });
});