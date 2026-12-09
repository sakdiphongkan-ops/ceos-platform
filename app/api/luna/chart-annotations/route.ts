"use server";

import { NextResponse } from "next/server";
import { getLunaUser } from "../../../../lib/luna2/auth";
import { createAdminClient } from "../../../../lib/supabase/admin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ALLOWED_INTERVALS = new Set(["1m", "5m", "15m", "60m"]);
const ALLOWED_TYPES = new Set(["trend", "ray", "horizontal", "vertical", "rectangle"]);
const MAX_DRAWINGS = 300;
const MAX_PAYLOAD_CHARS = 220_000;

type Anchor = { time: number; price: number };
type Drawing = {
  id: string;
  type: "trend" | "ray" | "horizontal" | "vertical" | "rectangle";
  points: Anchor[];
  color: string;
  createdAt: string;
};

function json(body: unknown, status = 200) {
  return NextResponse.json(body, {
    status,
    headers: {
      "Cache-Control": "private, no-store, max-age=0",
      Vary: "Cookie",
    },
  });
}

function validScope(symbolValue: unknown, intervalValue: unknown) {
  const symbol = typeof symbolValue === "string" ? symbolValue.trim().toUpperCase() : "";
  const interval = typeof intervalValue === "string" ? intervalValue : "";
  if (!/^[A-Z0-9]{2,12}$/.test(symbol) || !ALLOWED_INTERVALS.has(interval)) return null;
  return { symbol, interval };
}

function normalizeDrawings(value: unknown): Drawing[] | null {
  if (!Array.isArray(value) || value.length > MAX_DRAWINGS) return null;
  const ids = new Set<string>();
  const result: Drawing[] = [];

  for (const raw of value) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const item = raw as Record<string, unknown>;
    const id = typeof item.id === "string" ? item.id : "";
    const type = typeof item.type === "string" ? item.type : "";
    const color = typeof item.color === "string" ? item.color : "";
    const createdAt = typeof item.createdAt === "string" ? item.createdAt : "";
    const createdAtMs = Date.parse(createdAt);
    if (
      !/^[A-Za-z0-9-]{1,96}$/.test(id) ||
      ids.has(id) ||
      !ALLOWED_TYPES.has(type) ||
      !/^#[0-9A-Fa-f]{6}$/.test(color) ||
      !Number.isFinite(createdAtMs)
    ) return null;

    const expectedPoints = type === "horizontal" || type === "vertical" ? 1 : 2;
    if (!Array.isArray(item.points) || item.points.length !== expectedPoints) return null;

    const points: Anchor[] = [];
    for (const rawPoint of item.points) {
      if (!rawPoint || typeof rawPoint !== "object" || Array.isArray(rawPoint)) return null;
      const point = rawPoint as Record<string, unknown>;
      const time = point.time;
      const price = point.price;
      if (
        typeof time !== "number" ||
        !Number.isFinite(time) ||
        time <= 0 ||
        time > 4_102_444_800 ||
        typeof price !== "number" ||
        !Number.isFinite(price) ||
        price <= 0 ||
        price > 10_000_000
      ) return null;
      points.push({ time, price });
    }
    ids.add(id);
    result.push({
      id,
      type: type as Drawing["type"],
      points,
      color,
      createdAt: new Date(createdAtMs).toISOString(),
    });
  }

  return result;
}

async function authenticatedUser() {
  try {
    return await getLunaUser();
  } catch {
    return null;
  }
}

export async function GET(request: Request) {
  const user = await authenticatedUser();
  if (!user) return json({ ok: false, error: "AUTHENTICATION_REQUIRED" }, 401);

  const url = new URL(request.url);
  const scope = validScope(url.searchParams.get("symbol"), url.searchParams.get("interval"));
  if (!scope) return json({ ok: false, error: "INVALID_CHART_SCOPE" }, 400);

  try {
    const admin = createAdminClient();
    const { data, error } = await admin
      .from("luna_chart_annotation_sets")
      .select("drawings,updated_at")
      .eq("user_id", user.id)
      .eq("symbol", scope.symbol)
      .eq("interval", scope.interval)
      .maybeSingle();

    if (error) return json({ ok: false, error: "ANNOTATION_READ_FAILED" }, 503);
    const drawings = normalizeDrawings(data?.drawings ?? []);
    if (!drawings) return json({ ok: false, error: "ANNOTATION_DATA_INVALID" }, 500);
    return json({ ok: true, symbol: scope.symbol, interval: scope.interval, drawings, updated_at: data?.updated_at ?? null });
  } catch {
    return json({ ok: false, error: "ANNOTATION_SERVICE_UNAVAILABLE" }, 503);
  }
}

export async function PUT(request: Request) {
  const user = await authenticatedUser();
  if (!user) return json({ ok: false, error: "AUTHENTICATION_REQUIRED" }, 401);

  let body: Record<string, unknown>;
  try {
    const text = await request.text();
    if (text.length > MAX_PAYLOAD_CHARS) return json({ ok: false, error: "ANNOTATION_PAYLOAD_TOO_LARGE" }, 413);
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return json({ ok: false, error: "INVALID_ANNOTATION_PAYLOAD" }, 400);
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return json({ ok: false, error: "INVALID_ANNOTATION_PAYLOAD" }, 400);
  }

  const scope = validScope(body.symbol, body.interval);
  if (!scope) return json({ ok: false, error: "INVALID_CHART_SCOPE" }, 400);
  const drawings = normalizeDrawings(body.drawings);
  if (!drawings) return json({ ok: false, error: "INVALID_ANNOTATIONS" }, 400);

  try {
    const admin = createAdminClient();
    const { data, error } = await admin
      .from("luna_chart_annotation_sets")
      .upsert({
        user_id: user.id,
        symbol: scope.symbol,
        market: "SET",
        interval: scope.interval,
        schema_version: 1,
        drawings,
        updated_at: new Date().toISOString(),
      }, { onConflict: "user_id,symbol,interval" })
      .select("drawings,updated_at")
      .single();

    if (error || !data) return json({ ok: false, error: "ANNOTATION_WRITE_FAILED" }, 503);
    return json({ ok: true, symbol: scope.symbol, interval: scope.interval, drawings: data.drawings, updated_at: data.updated_at });
  } catch {
    return json({ ok: false, error: "ANNOTATION_SERVICE_UNAVAILABLE" }, 503);
  }
}

export async function DELETE(request: Request) {
  const user = await authenticatedUser();
  if (!user) return json({ ok: false, error: "AUTHENTICATION_REQUIRED" }, 401);

  const url = new URL(request.url);
  const scope = validScope(url.searchParams.get("symbol"), url.searchParams.get("interval"));
  if (!scope) return json({ ok: false, error: "INVALID_CHART_SCOPE" }, 400);

  try {
    const admin = createAdminClient();
    const { error } = await admin
      .from("luna_chart_annotation_sets")
      .delete()
      .eq("user_id", user.id)
      .eq("symbol", scope.symbol)
      .eq("interval", scope.interval);
    if (error) return json({ ok: false, error: "ANNOTATION_DELETE_FAILED" }, 503);
    return json({ ok: true, symbol: scope.symbol, interval: scope.interval });
  } catch {
    return json({ ok: false, error: "ANNOTATION_SERVICE_UNAVAILABLE" }, 503);
  }
}
