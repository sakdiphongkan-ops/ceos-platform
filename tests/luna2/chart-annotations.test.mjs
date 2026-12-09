import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const read = (path) => readFileSync(join(root, path), "utf8");

test("chart annotations use an isolated table with service-role-only access", () => {
  const schema = read("supabase/migrations/20261209012711_luna_chart_annotation_sets_v1_20261209.sql");
  const policy = read("supabase/migrations/20261209012742_luna_chart_annotation_service_role_policy_v1_20261209.sql");

  assert.match(schema, /create table public\.luna_chart_annotation_sets/i);
  assert.match(schema, /references auth\.users\(id\) on delete cascade/i);
  assert.match(schema, /enable row level security/i);
  assert.match(schema, /revoke all .* from public, anon, authenticated/i);
  assert.match(schema, /grant select, insert, update, delete .* to service_role/i);
  assert.match(policy, /for all\s+to service_role\s+using \(true\)\s+with check \(true\)/i);
  assert.doesNotMatch(schema, /luna_orders|luna_fills|luna_paper_trade_ledger|luna_positions/i);
});

test("annotation API requires a verified LUNA user and scopes every database operation", () => {
  const route = read("app/api/luna/chart-annotations/route.ts");

  assert.match(route, /getLunaUser/);
  assert.match(route, /if \(!user\).*AUTHENTICATION_REQUIRED/s);
  assert.match(route, /createAdminClient/);
  assert.ok((route.match(/\.eq\("user_id", user\.id\)/g) ?? []).length >= 3);
  assert.match(route, /onConflict: "user_id,symbol,interval"/);
  assert.match(route, /Cache-Control.*private, no-store/s);
});

test("annotation API validates scope, drawing count, ids, types and time/price anchors", () => {
  const route = read("app/api/luna/chart-annotations/route.ts");

  assert.match(route, /MAX_DRAWINGS = 300/);
  assert.match(route, /MAX_PAYLOAD_CHARS = 220_000/);
  assert.match(route, /ALLOWED_TYPES/);
  assert.match(route, /expectedPoints/);
  assert.match(route, /Number\.isFinite\(time\)/);
  assert.match(route, /Number\.isFinite\(price\)/);
  assert.match(route, /\.eq\("symbol", scope\.symbol\)/);
  assert.match(route, /\.eq\("interval", scope\.interval\)/);
});

test("chart draws are time/price anchored and persist through authenticated API, not shared browser storage", () => {
  const chart = read("app/luna/luna-drawing-chart.tsx");

  assert.match(chart, /await import\("lightweight-charts"\)/);
  assert.match(chart, /timeToCoordinate\(point\.time as any\)/);
  assert.match(chart, /coordinateToTime\(x\)/);
  assert.match(chart, /coordinateToPrice\(y\)/);
  assert.match(chart, /\/api\/luna\/chart-annotations/);
  assert.match(chart, /method: "PUT"/);
  assert.doesNotMatch(chart, /localStorage/);
  assert.match(chart, /"trend", "ray", "horizontal", "vertical", "rectangle"/);
});

test("market chart keeps the existing verified SETTRADE OHLC source contract", () => {
  const panel = read("app/luna/market-history-panel.tsx");
  assert.match(panel, /settrade-open-api-historical/);
  assert.match(panel, /result\.symbol !== symbol/);
  assert.match(panel, /result\.interval !== interval/);
  assert.match(panel, /LunaDrawingChart/);
  assert.match(panel, /fetchMarketBars\\(symbol, interval, 500\\)/);
});

test("temporary authenticated table grants were rolled back to server-only access", () => {
  const temporary = read("supabase/migrations/20261209013022_luna_chart_annotation_authenticated_owner_rls_v1_20261209.sql");
  const rollback = read("supabase/migrations/20261209013238_luna_chart_annotation_restore_service_role_only_v1_20261209.sql");

  assert.match(temporary, /to authenticated/i);
  assert.match(temporary, /auth\.uid\(\).*user_id/s);
  assert.match(rollback, /drop policy if exists .*owner_select/i);
  assert.match(rollback, /drop policy if exists .*owner_insert/i);
  assert.match(rollback, /drop policy if exists .*owner_update/i);
  assert.match(rollback, /revoke select, insert, update .* from authenticated/i);
  assert.doesNotMatch(rollback, /grant .* authenticated/i);
});

test("annotation load/save is account-scoped and does not write before initial load", () => {
  const chart = read("app/luna/luna-drawing-chart.tsx");
  assert.match(chart, /const annotationsReady = serverReadyKey === storageKey/);
  assert.match(chart, /dirtyVersion === 0\) return/);
  assert.match(chart, /const markDirty = useCallback/);
  assert.match(chart, /saveRevision === dirtyVersion/);
  assert.match(chart, /disabled=\{!annotationsReady\}/);
});
