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
