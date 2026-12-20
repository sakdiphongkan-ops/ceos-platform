import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

const supabase = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
);

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
    },
  });

Deno.serve(async (req: Request) => {
  try {
    if (req.method !== "GET") return json({ error: "GET required" }, 405);

    const url = new URL(req.url);
    if (url.searchParams.get("scope") !== "luna5y") {
      return json({ error: "invalid scope" }, 400);
    }

    const start = url.searchParams.get("start");
    const end = url.searchParams.get("end");
    if (!start || !end) {
      return json({ error: "start and end are required" }, 400);
    }

    const startDate = new Date(start + "T00:00:00Z");
    const endDate = new Date(end + "T00:00:00Z");
    if (!Number.isFinite(startDate.getTime()) || !Number.isFinite(endDate.getTime())) {
      return json({ error: "invalid date range" }, 400);
    }
    if (startDate > endDate) {
      return json({ error: "start must be <= end" }, 400);
    }

    const { data, error } = await supabase.rpc("luna_research_month_blob", {
      p_start: start,
      p_end: end,
    });
    if (error) throw error;

    const rows = Array.isArray(data) ? data : [];
    return json({ start, end, returned: rows.length, data: rows });
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : String(e) }, 500);
  }
});