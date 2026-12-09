import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const read = (path) => readFileSync(join(root, path), "utf8");

test("chart annotation migrations finish with service-role-only database access", () => {
  const schema = read("supabase/migrations/20261209012711_luna_chart_annotation_sets_v1_20261209.sql");
  const servicePolicy = read("supabase/migrations/20261209012742_luna_chart_annotation_service_role_policy_v1_20261209.sql");
  const historicalOwnerPolicy = read("supabase/migrations/20261209013022_luna_chart_annotation_authenticated_owner_rls_v1_20261209.sql");
  const restorePolicy = read("supabase/migrations/20261209013238_luna_chart_annotation_restore_service_role_only_v1_20261209.sql");

  assert.match(schema, /create table public\.luna_chart_annotation_sets/i);
  assert.match(schema, /references auth\.users\(id\) on delete cascade/i);
  assert.match(schema, /enable row level security/i);
  assert.match(schema, /revoke all[\s\S]*?from public, anon, authenticated/i);
  assert.match(schema, /grant select, insert, update, delete[\s\S]*?to service_role/i);
  assert.match(servicePolicy, /for all\s+to service_role\s+using \(true\)\s+with check \(true\)/i);

  // Preserve the applied migration history but assert its owner-only direct API
  // access is explicitly revoked by the next migration.
  assert.match(historicalOwnerPolicy, /to authenticated/i);
  assert.match(historicalOwnerPolicy, /auth\.uid\(\).*user_id/s);
  assert.match(restorePolicy, /drop policy if exists "luna_chart_annotation_sets_owner_select"/i);
  assert.match(restorePolicy, /revoke all[\s\S]*?from public, anon, authenticated/i);
  assert.match(restorePolicy, /grant select, insert, update, delete[\s\S]*?to service_role/i);
  assert.match(restorePolicy, /for all\s+to service_role\s+using \(true\)\s+with check \(true\)/i);

  assert.doesNotMatch(schema, /luna_orders|luna_fills|luna_paper_trade_ledger|luna_positions/i);
});

test("annotation API requires a verified LUNA user and scopes every database operation", () => {
  const route = read("app/api/luna/chart-annotations/route.ts");

  assert.match(route, /getLunaUser/);
  assert.match(route, /if \(!user\).*AUTHENTICATION_REQUIRED/s);
  assert.match(route, /createAdminClient/);
  assert.ok((route.match(/\.eq\("user_id", user\.id\)/g) ?? []).length >= 2);
  assert.match(route, /user_id: user\.id/);
  assert.match(route, /onConflict: "user_id,symbol,interval"/);
  assert.match(route, /Cache-Control.*private, no-store/s);
  assert.match(route, /MAX_PAYLOAD_CHARS = 220_000/);
  assert.match(route, /MAX_DRAWINGS = 300/);
});

test("annotation API validates drawing ids, shapes, and finite price/time anchors", () => {
  const route = read("app/api/luna/chart-annotations/route.ts");

  assert.match(route, /ALLOWED_TYPES/);
  assert.match(route, /expectedPoints/);
  assert.match(route, /Number\.isFinite\(time\)/);
  assert.match(route, /Number\.isFinite\(price\)/);
  assert.match(route, /\.eq\("symbol", scope\.symbol\)/);
  assert.match(route, /\.eq\("interval", scope\.interval\)/);
});

test("chart draws are anchored by chart time and price and persist through the authenticated API", () => {
  const chart = read("app/luna/luna-drawing-chart.tsx");

  assert.match(chart, /await import\("lightweight-charts"\)/);
  assert.match(chart, /timeToIndex\(time as any, false\)/);
  assert.match(chart, /logicalToCoordinate\(logical\)/);
  assert.match(chart, /coordinateToTime\(x\)/);
  assert.match(chart, /coordinateToPrice\(y\)/);
  assert.match(chart, /\/api\/luna\/chart-annotations/);
  assert.match(chart, /method: "PUT"/);
  assert.doesNotMatch(chart, /localStorage/);
  assert.match(chart, /"trend", "ray", "horizontal", "vertical", "rectangle"/);
  assert.match(chart, /strokeWidth=\{16\}/);
  assert.match(chart, /r=\{13\}/);
  assert.match(chart, /snapToOhlc/);
  assert.match(chart, /nearest\.open, nearest\.high, nearest\.low, nearest\.close/);
});

test("market chart keeps the SETTRADE OHLC source contract and 500-bar scrollback", () => {
  const panel = read("app/luna/market-history-panel.tsx");
  assert.match(panel, /settrade-open-api-historical/);
  assert.match(panel, /result\.symbol !== symbol/);
  assert.match(panel, /result\.interval !== interval/);
  assert.match(panel, /LunaDrawingChart/);
  assert.match(panel, /fetchMarketBars\(symbol, interval, 500\)/);
  assert.doesNotMatch(panel, /window\.setInterval/);
  assert.match(panel, /addEventListener\("focus"/);
});
