import { createClient } from "npm:@supabase/supabase-js@2";

const supabaseUrl = Deno.env.get("SUPABASE_URL");
const secretKeys = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}");
const serviceKey = secretKeys["default"] ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
if (!supabaseUrl || !serviceKey) throw new Error("SUPABASE_SERVER_CREDENTIALS_MISSING");

const db = createClient(supabaseUrl, serviceKey, {
  auth: { persistSession: false, autoRefreshToken: false },
});
const WORKER_ID = "luna-fundamental-screening-worker-v1";
const SCREENING_VERSION = "luna-fundamental-first-pass-v1.1";
const SOURCE_SCREENING_VERSIONS = ["luna-financial-first-pass-v33", "luna-financial-first-pass-v32", "luna-financial-first-pass-v31", "luna-financial-first-pass-v30", "luna-financial-first-pass-v29", "luna-financial-first-pass-v28", "luna-financial-first-pass-v27", "luna-financial-first-pass-v26", "luna-financial-first-pass-v25", "luna-financial-first-pass-v24", "luna-financial-first-pass-v23", "luna-financial-first-pass-v22", "luna-financial-first-pass-v21", "luna-financial-first-pass-v20", "luna-financial-first-pass-v19", "luna-financial-first-pass-v18", "luna-financial-first-pass-v17", "luna-financial-first-pass-v16", "luna-financial-first-pass-v15", "luna-financial-first-pass-v14", "luna-financial-first-pass-v13", "luna-financial-first-pass-v12", "luna-financial-first-pass-v11", "luna-financial-first-pass-v10", "luna-financial-first-pass-v9", "luna-financial-first-pass-v8", "luna-financial-first-pass-v7", "luna-financial-first-pass-v6", "luna-financial-first-pass-v5"];
const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });

async function authorized(req: Request): Promise<boolean> {
  const schedulerToken = req.headers.get("x-luna-scheduler");
  if (schedulerToken) {
    const check = await db.rpc("luna_validate_disclosure_scheduler_token", {
      p_token: schedulerToken,
    });
    if (!check.error && check.data === true) return true;
  }
  const bearer = (req.headers.get("authorization") ?? "").replace(/^Bearer\\s+/i, "");
  return Boolean(serviceKey && bearer === serviceKey);
}

function arr(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x) => typeof x === "string").map((x) => x.trim()).filter(Boolean) : [];
}
function obj(v: unknown): Record<string, any> {
  return v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, any> : {};
}
function isSecUrl(value: unknown): boolean {
  try {
    const u = new URL(String(value ?? ""));
    return u.protocol === "https:" && (u.hostname.toLowerCase() === "sec.or.th" || u.hostname.toLowerCase().endsWith(".sec.or.th"));
  } catch {
    return false;
  }
}
function dateValue(v: unknown): Date | null {
  if (typeof v !== "string" || !v.trim()) return null;
  const d = new Date(v);
  return Number.isFinite(d.getTime()) ? d : null;
}
function ageDays(d: Date, now: Date): number {
  return Math.floor((now.getTime() - d.getTime()) / 86400000);
}
function numberOrNull(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  return null;
}
function metricSummary(metrics: Record<string, any>) {
  const derived = obj(metrics.derived);
  const q = obj(metrics.quarter);
  const b = obj(metrics.balance);
  return {
    quarter_revenue_reported: numberOrNull(q.revenue),
    quarter_revenue_prior_year_reported: numberOrNull(q.revenue_prior_year),
    quarter_revenue_yoy_pct: numberOrNull(derived.quarter_revenue_yoy_pct),
    quarter_net_profit_reported: numberOrNull(q.net_profit_parent ?? q.net_profit_consolidated ?? q.net_profit_period),
    quarter_net_profit_prior_year_reported: numberOrNull(q.net_profit_parent_prior_year ?? q.net_profit_consolidated_prior_year ?? q.net_profit_period_prior_year),
    quarter_profit_yoy_pct: numberOrNull(derived.quarter_profit_yoy_pct),
    quarter_gross_margin_pct: numberOrNull(derived.quarter_gross_margin_pct),
    quarter_parent_net_margin_pct: numberOrNull(derived.quarter_parent_net_margin_pct),
    current_ratio: numberOrNull(derived.current_ratio),
    liabilities_to_equity: numberOrNull(derived.liabilities_to_equity),
    cash_to_current_liabilities: numberOrNull(derived.cash_to_current_liabilities),
    units_by_sheet: obj(metrics.unit_by_sheet),
    core_metric_unit_sheets: [...new Set([
      metrics.quarter_sheet, metrics.quarter_continuation, metrics.balance_sheet,
      metrics.liability_sheet, metrics.liability_continuation,
    ].filter((v) => typeof v === "string" && v.trim().length > 0))],
    unknown_units_outside_core_metric_sheets: Object.entries(obj(metrics.unit_by_sheet))
      .filter(([name, unit]) => String(unit).toLowerCase() === "unknown" &&
        ![metrics.quarter_sheet, metrics.quarter_continuation, metrics.balance_sheet,
          metrics.liability_sheet, metrics.liability_continuation].includes(name))
      .map(([name]) => name),
    units_are_as_reported: true,
  };
}

async function writeAssessment(payload: Record<string, any>) {
  const { data, error } = await db
    .from("luna_fundamental_screening_assessments")
    .upsert(payload, { onConflict: "symbol,screener_version,run_date" })
    .select("id,symbol,outcome,period_end,source_verified,reason")
    .single();
  if (error) throw new Error("ASSESSMENT_UPSERT_FAILED:" + error.message);
  return data;
}
async function finishTask(taskId: string, status: string, errorText: string | null, metadata: Record<string, unknown>) {
  const { data, error } = await db.rpc("luna_finish_screening_task", {
    p_task_id: taskId,
    p_worker_id: WORKER_ID,
    p_status: status,
    p_error: errorText,
    p_metadata: metadata,
  });
  if (error) throw new Error("QUEUE_FINISH_FAILED:" + error.message);
  return data;
}

async function assessTask(task: any) {
  const symbol = String(task.symbol ?? "").trim().toUpperCase();
  if (!symbol) throw new Error("TASK_SYMBOL_MISSING");
  const runDate = new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10);
  const now = new Date();

  const { data: screening, error: screeningError } = await db
    .from("luna_disclosure_screenings")
    .select("id,symbol,disclosure_id,asof_date,screening_version,status,metrics,flags,missing_fields,source_urls,confidence,rationale,created_at")
    .eq("symbol", symbol)
    .in("screening_version", SOURCE_SCREENING_VERSIONS)
    // Fresh parser passes must outrank prior rows whose asof_date was a fallback extraction date.
    .order("created_at", { ascending: false })
    .order("asof_date", { ascending: false, nullsFirst: false })
    .limit(1)
    .maybeSingle();
  if (screeningError) throw new Error("SCREENING_READ_FAILED:" + screeningError.message);

  const sector = typeof task.metadata?.sector === "string" ? task.metadata.sector : null;
  const industry = typeof task.metadata?.industry === "string" ? task.metadata.industry : null;
  const basePayload: Record<string, any> = {
    task_id: task.id,
    symbol,
    screener_version: SCREENING_VERSION,
    run_date: runDate,
    sector,
    industry,
    flags: [],
    missing_fields: [],
    metrics_summary: {},
    source_urls: [],
    source_verified: false,
  };

  if (!screening) {
    const assessment = await writeAssessment({
      ...basePayload,
      outcome: "WAITING_FOR_DATA",
      confidence: 0,
      reason: "No extracted financial screening is available for this symbol yet; this is not a pass or a fail.",
    });
    await finishTask(task.id, "WAITING_FOR_DATA", null, {
      worker_version: SCREENING_VERSION,
      wait_reason: "NO_FINANCIAL_SCREENING",
      last_screening_id: null,
      checked_at: now.toISOString(),
    });
    return { symbol, outcome: assessment.outcome, reason: assessment.reason };
  }

  const metrics = obj(screening.metrics);
  const flagsObject = obj(screening.flags);
  const flags = arr(flagsObject.flags ?? screening.flags);
  const reportedMissingFields = arr(screening.missing_fields);
  const sourceUrls = arr(screening.source_urls);
  const confidence = numberOrNull(screening.confidence) ?? 0;
  const q = obj(metrics.quarter);
  const b = obj(metrics.balance);
  const derived = obj(metrics.derived);
  const unitBySheet = obj(metrics.unit_by_sheet);
  const criticalUnitSheetNames = [...new Set([
    metrics.quarter_sheet,
    metrics.quarter_continuation,
    metrics.balance_sheet,
    metrics.liability_sheet,
    metrics.liability_continuation,
  ].filter((v): v is string => typeof v === "string" && v.trim().length > 0))];
  const unitEvidencePresent =
    typeof metrics.quarter_sheet === "string" &&
    typeof metrics.balance_sheet === "string" &&
    criticalUnitSheetNames.length >= 2 &&
    criticalUnitSheetNames.every((name) =>
      typeof unitBySheet[name] === "string" &&
      unitBySheet[name].trim().length > 0 &&
      unitBySheet[name].toLowerCase() !== "unknown"
    );
  const unknownUnit = !unitEvidencePresent;
  // Unknown units on auxiliary/non-metric tabs are retained in metrics_summary but do not invalidate calculations whose source sheets have known units.
  const missingFields = reportedMissingFields.filter((field) =>
    field !== "financial_unit_unknown" || unknownUnit
  );
  const localPayload = {
    ...basePayload,
    screening_id: screening.id,
    confidence,
    flags,
    missing_fields: missingFields,
    metrics_summary: { ...metricSummary(metrics), source_screening_version: screening.screening_version, source_screening_created_at: screening.created_at },
    source_urls: sourceUrls,
  };

  let disclosure: any = null;
  if (screening.disclosure_id) {
    const disclosureResult = await db
      .from("luna_disclosures")
      .select("id,source,symbol,source_url,period_end,report_period,consolidated,extraction_status,updated_at,raw_metadata")
      .eq("id", screening.disclosure_id)
      .maybeSingle();
    if (disclosureResult.error) throw new Error("DISCLOSURE_READ_FAILED:" + disclosureResult.error.message);
    disclosure = disclosureResult.data;
  }
  const officialUrlVerified = Boolean(
    disclosure?.source === "SEC_PUBLIC_IDISC" &&
    String(disclosure?.symbol ?? "").toUpperCase() === symbol &&
    isSecUrl(disclosure?.source_url) &&
    sourceUrls.some((url) => url === disclosure?.source_url && isSecUrl(url))
  );
  const periodEnd = dateValue(disclosure?.period_end);
  const periodEndString = periodEnd ? periodEnd.toISOString().slice(0, 10) : null;
  const sectorLower = (String(sector ?? "") + " " + String(industry ?? "")).toLowerCase();
  const specialistSector = /(finance|securit|bank|insur|property fund|reit|real estate investment trust|mutual fund)/i.test(sectorLower);
  const keyMetricsPresent =
    (numberOrNull(q.revenue) !== null || numberOrNull(q.revenue_prior_year) !== null) &&
    (numberOrNull(q.net_profit_parent ?? q.net_profit_consolidated ?? q.net_profit_period) !== null) &&
    (numberOrNull(b.total_assets) !== null) &&
    (numberOrNull(b.total_liabilities) !== null);
  const daysOld = periodEnd ? ageDays(periodEnd, now) : null;

  const reviewReasons: string[] = [];
  if (!officialUrlVerified) reviewReasons.push("OFFICIAL_SEC_SOURCE_NOT_VERIFIED");
  if (!disclosure) reviewReasons.push("DISCLOSURE_ROW_MISSING");
  if (disclosure && disclosure.extraction_status !== "EXTRACTED") reviewReasons.push("DOCUMENT_NOT_MARKED_EXTRACTED");
  if (!periodEnd || disclosure?.report_period !== "Q") reviewReasons.push("VALID_QUARTER_PERIOD_NOT_CONFIRMED");
  if (disclosure && disclosure.consolidated !== true && disclosure.consolidated !== false) reviewReasons.push("CONSOLIDATION_BASIS_UNKNOWN");
  if (!unitEvidencePresent || unknownUnit || missingFields.includes("financial_unit_unknown")) reviewReasons.push("FINANCIAL_UNITS_NOT_CONFIRMED");
  if (!keyMetricsPresent) reviewReasons.push("CORE_FINANCIAL_METRICS_INCOMPLETE");
  if (missingFields.length > 0) reviewReasons.push("SOURCE_SCREENING_HAS_MISSING_FIELDS");
  if (confidence < 0.8) reviewReasons.push("AUTOMATED_EXTRACTION_CONFIDENCE_BELOW_THRESHOLD");
  if (!sector || sector.toLowerCase() === "(unknown)") reviewReasons.push("SECTOR_CLASSIFICATION_INCOMPLETE");
  if (specialistSector) reviewReasons.push("SECTOR_SPECIFIC_RULES_REQUIRED");

  if (periodEnd && daysOld !== null && daysOld > 430) {
    const assessment = await writeAssessment({
      ...localPayload,
      outcome: "INSUFFICIENT_DATA",
      period_end: periodEndString,
      source_verified: officialUrlVerified,
      reason: "Most recent extracted quarter is over 430 days old; waiting for a newer filing rather than treating stale data as current.",
    });
    await finishTask(task.id, "WAITING_FOR_DATA", null, {
      worker_version: SCREENING_VERSION,
      wait_reason: "STALE_FINANCIAL_PERIOD",
      last_screening_id: screening.id,
      checked_at: now.toISOString(),
    });
    return { symbol, outcome: assessment.outcome, period_end: periodEndString, reason: assessment.reason };
  }

  if (reviewReasons.length > 0) {
    const assessment = await writeAssessment({
      ...localPayload,
      outcome: "REVIEW_REQUIRED",
      period_end: periodEndString,
      source_verified: officialUrlVerified,
      reason: "Automatic first-pass stopped before classification: " + [...new Set(reviewReasons)].join("; "),
    });
    await finishTask(task.id, "REVIEW_REQUIRED", null, {
      worker_version: SCREENING_VERSION,
      review_reasons: [...new Set(reviewReasons)],
      screening_id: screening.id,
      checked_at: now.toISOString(),
    });
    return { symbol, outcome: assessment.outcome, period_end: periodEndString, reason: assessment.reason };
  }

  const riskFlags = new Set([
    "QUARTERLY_NET_LOSS",
    "CURRENT_RATIO_BELOW_1",
    "HIGH_LIABILITIES_TO_EQUITY",
  ]);
  const hasHardRisk = flags.some((f) => riskFlags.has(f)) ||
    (flags.includes("QUARTERLY_REVENUE_DOWN_YOY") && flags.includes("QUARTERLY_PROFIT_DOWN_YOY"));
  const hasWatchSignal = flags.some((f) =>
    ["QUARTERLY_REVENUE_DOWN_YOY", "QUARTERLY_PROFIT_DOWN_YOY", "CASH_BELOW_CURRENT_LIABILITIES_REVIEW"].includes(f)
  );
  const outcome = hasHardRisk ? "RISK_FLAG" : hasWatchSignal ? "WATCH" : "PASS_TO_NEXT_LAYER";
  const reason = hasHardRisk
    ? "Provisional first-pass risk rule triggered; not a buy/sell signal and requires independent audit."
    : hasWatchSignal
      ? "Provisional first-pass watch rule triggered; not a buy/sell signal and requires independent audit."
      : "No configured first-pass red flag found in the extracted fields; this only qualifies for the next research layer, not a trade decision.";

  const assessment = await writeAssessment({
    ...localPayload,
    outcome,
    period_end: periodEndString,
    source_verified: officialUrlVerified,
    reason,
  });
  await finishTask(task.id, "COMPLETED", null, {
    worker_version: SCREENING_VERSION,
    screening_id: screening.id,
    assessment_outcome: outcome,
    source_verified: officialUrlVerified,
    checked_at: now.toISOString(),
  });
  return { symbol, outcome: assessment.outcome, period_end: periodEndString, flags, reason };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return json({ ok: true });
  if (!(await authorized(req))) return json({ ok: false, error: "unauthorized" }, 401);
  if (req.method !== "POST") return json({ ok: false, error: "POST required" }, 405);

  let claimedTasks: any[] = [];
  try {
    const body = await req.json().catch(() => ({}));
    const rawLimit = Number(body.limit ?? 25);
    if (!Number.isFinite(rawLimit)) return json({ ok: false, error: "INVALID_LIMIT" }, 400);
    const limit = Math.max(1, Math.min(25, Math.floor(rawLimit)));
    const { data: claimed, error: claimError } = await db.rpc("luna_claim_screening_tasks_by_type", {
      p_worker_id: WORKER_ID,
      p_task_type: "DAILY_FIRST_PASS",
      p_limit: limit,
    });
    if (claimError) throw new Error("WORK_QUEUE_CLAIM_FAILED:" + claimError.message);
    claimedTasks = (claimed ?? []) as any[];
    if (claimedTasks.length === 0) {
      return json({ ok: true, worker: WORKER_ID, claimed: 0, outcomes: {}, results: [] });
    }

    const results: any[] = [];
    for (let i = 0; i < claimedTasks.length; i += 5) {
      const batch = claimedTasks.slice(i, i + 5);
      const finished = await Promise.all(batch.map(async (task: any) => {
        try {
          return await assessTask(task);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          try {
            await finishTask(task.id, "FAILED", message.slice(0, 1500), {
              worker_version: SCREENING_VERSION,
              worker_error_at: new Date().toISOString(),
            });
          } catch (finishError) {
            return {
              symbol: task.symbol,
              outcome: "WORKER_AND_QUEUE_FINISH_ERROR",
              error: message.slice(0, 300),
              finish_error: String(finishError).slice(0, 300),
            };
          }
          return { symbol: task.symbol, outcome: "FAILED_REQUEUED_OR_QUARANTINED", error: message.slice(0, 300) };
        }
      }));
      results.push(...finished);
    }
    const outcomes: Record<string, number> = {};
    for (const item of results) outcomes[item.outcome] = (outcomes[item.outcome] ?? 0) + 1;
    return json({
      ok: true,
      worker: WORKER_ID,
      version: SCREENING_VERSION,
      claimed: claimedTasks.length,
      outcomes,
      results,
      safety: {
        no_synthetic_metrics: true,
        source_required: "Official SEC disclosure URL",
        pass_to_next_layer_is_not_trade_approval: true,
        trade_signals_created: 0,
        orders_created: 0,
      },
    });
  } catch (error) {
    return json({
      ok: false,
      worker: WORKER_ID,
      error: error instanceof Error ? error.message : String(error),
      claimed: claimedTasks.length,
    }, 500);
  }
});
