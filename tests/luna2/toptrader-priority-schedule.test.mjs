import test from "node:test";
import assert from "node:assert/strict";
import {
  buildPrioritySymbols,
  isFullUniverseSweepMinute,
} from "../../supabase/functions/luna-toptrader-market-ingest/priority-symbols.mjs";

test("recognizes the configured full-universe sweep minutes", () => {
  for (const minute of [1, 16, 31, 46]) {
    assert.equal(isFullUniverseSweepMinute(minute), true, `minute ${minute}`);
  }
});

test("does not skip configured priority polling minutes", () => {
  for (const minute of [11, 26, 41, 56]) {
    assert.equal(isFullUniverseSweepMinute(minute), false, `minute ${minute}`);
  }
});

test("does not classify unrelated minutes as a full sweep", () => {
  for (const minute of [0, 2, 10, 12, 15, 30, 45, 59]) {
    assert.equal(isFullUniverseSweepMinute(minute), false, `minute ${minute}`);
  }
});

test("rejects out-of-range and non-integer minute values", () => {
  for (const minute of [-1, 60, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(isFullUniverseSweepMinute(minute), false, `minute ${minute}`);
  }
});

test("keeps held positions ahead of queued orders and candidates", () => {
  const result = buildPrioritySymbols({
    activeSymbols: ["PTT", "AOT", "KBANK", "SCB"],
    heldSymbols: ["KBANK", "PTT"],
    queuedSymbols: ["SCB"],
    signalSymbols: ["AOT"],
    limit: 3,
  });
  assert.deepEqual(result.symbols, ["KBANK", "PTT", "SCB"]);
  assert.equal(result.heldCount, 2);
});

test("uses a lock-free read for an existing V1.5 session and locks only the create/reopen path", async () => {
  const { readFile } = await import("node:fs/promises");
  const { fileURLToPath } = await import("node:url");
  const { dirname, resolve } = await import("node:path");
  const migrationPath = resolve(
    dirname(fileURLToPath(import.meta.url)),
    "../../supabase/migrations/20261209164500_luna_intraday_session_open_fast_path.sql",
  );
  const sql = await readFile(migrationPath, "utf8");

  const initialOpenRead = sql.indexOf("SELECT s.*");
  const initialReadStatus = sql.indexOf("s.status = 'OPEN'", initialOpenRead);
  const advisoryLock = sql.indexOf("pg_advisory_xact_lock");
  const lockedRecheck = sql.indexOf("SELECT s.*", advisoryLock);

  assert.ok(initialOpenRead >= 0, "initial session lookup must exist");
  assert.ok(initialReadStatus > initialOpenRead, "initial lookup must target an OPEN session");
  assert.ok(advisoryLock > initialReadStatus, "existing-session lookup must precede the lock");
  assert.ok(lockedRecheck > advisoryLock, "creation path must recheck after acquiring the lock");
  assert.equal((sql.match(/pg_advisory_xact_lock/g) ?? []).length, 1, "exactly one advisory lock must guard create/reopen");
  assert.match(sql, /v_strategy constant text := 'luna-th1h-v1\.5\.0-qualitygate-research'/);
  assert.match(sql, /v_time >= time '09:45'/);
  assert.match(sql, /v_time < time '16:30'/);
  assert.match(sql, /INSERT INTO public\.luna_sessions/i);
  assert.match(sql, /UPDATE public\.luna_sessions/i);
  assert.doesNotMatch(sql, /INSERT INTO public\.(luna_market_ticks|luna_paper_live_orders|luna_paper_live_fills|luna_ledger|luna_portfolio)/i);
  assert.doesNotMatch(sql, /UPDATE public\.(luna_market_ticks|luna_paper_live_orders|luna_paper_live_fills|luna_ledger|luna_portfolio)/i);
});
