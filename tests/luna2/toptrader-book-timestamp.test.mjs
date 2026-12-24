import test from "node:test";
import assert from "node:assert/strict";
import {
  normalizeFutureBookTimestamp,
  normalizeFutureBookTimestampBatch,
  TOPTRADER_BOOK_UTC_PLUS_7_OFFSET_MS,
} from "../../supabase/functions/luna-toptrader-ws-ingest/book-timestamp-normalizer.mjs";

const nowMs = Date.parse("2026-12-24T05:21:52.000Z");
const tickMs = Date.parse("2026-12-24T05:21:50.000Z");

test("leaves a correctly encoded UTC Book timestamp unchanged", () => {
  const raw = Date.parse("2026-12-24T05:21:49.000Z");
  const result = normalizeFutureBookTimestamp({
    rawTimestampMs: raw,
    nowMs,
    tickTimestampMs: tickMs,
  });
  assert.equal(result.status, "UNCHANGED");
  assert.equal(result.timestampMs, raw);
  assert.equal(result.offsetMs, 0);
});

test("normalizes a confirmed UTC+07 Book epoch using a fresh same-symbol Tick", () => {
  const corrected = tickMs;
  const raw = corrected + TOPTRADER_BOOK_UTC_PLUS_7_OFFSET_MS;
  const result = normalizeFutureBookTimestamp({
    rawTimestampMs: raw,
    nowMs,
    tickTimestampMs: tickMs,
  });
  assert.equal(result.status, "NORMALIZED_UTC_PLUS_7");
  assert.equal(result.timestampMs, corrected);
  assert.equal(result.offsetMs, 25_200_000);
  assert.equal(result.pairSkewMs, 0);
});

test("rejects a future Book timestamp without a same-symbol Tick reference", () => {
  const result = normalizeFutureBookTimestamp({
    rawTimestampMs: tickMs + TOPTRADER_BOOK_UTC_PLUS_7_OFFSET_MS,
    nowMs,
    tickTimestampMs: null,
  });
  assert.equal(result.status, "REJECT");
  assert.equal(result.reason, "FUTURE_BOOK_WITHOUT_SAME_SYMBOL_TICK_REFERENCE");
});

test("rejects arbitrary future timestamps that do not match the UTC+07 signature", () => {
  const result = normalizeFutureBookTimestamp({
    rawTimestampMs: nowMs + 60 * 60 * 1000,
    nowMs,
    tickTimestampMs: tickMs,
  });
  assert.equal(result.status, "REJECT");
  assert.equal(result.reason, "FUTURE_BOOK_NOT_UTC_PLUS_7");
});

test("rejects a normalized Book/Tick pair outside the 25-second skew limit", () => {
  const freshTickMs = nowMs - 40_000;
  const corrected = freshTickMs + 30_001;
  const result = normalizeFutureBookTimestamp({
    rawTimestampMs: corrected + TOPTRADER_BOOK_UTC_PLUS_7_OFFSET_MS,
    nowMs,
    tickTimestampMs: freshTickMs,
  });
  assert.equal(result.status, "REJECT");
  assert.equal(result.reason, "NORMALIZED_BOOK_TICK_PAIR_SKEW");
});

test("rejects a stale Tick reference even if the adjusted Book time appears recent", () => {
  const staleTick = nowMs - 70_000;
  const corrected = nowMs - 5_000;
  const result = normalizeFutureBookTimestamp({
    rawTimestampMs: corrected + TOPTRADER_BOOK_UTC_PLUS_7_OFFSET_MS,
    nowMs,
    tickTimestampMs: staleTick,
  });
  assert.equal(result.status, "REJECT");
  assert.equal(result.reason, "TICK_REFERENCE_AGE_OUT_OF_RANGE");
});

test("rejects a Book observation just beyond the 60-second freshness gate", () => {
  const corrected = nowMs - 60_001;
  const result = normalizeFutureBookTimestamp({
    rawTimestampMs: corrected + TOPTRADER_BOOK_UTC_PLUS_7_OFFSET_MS,
    nowMs,
    tickTimestampMs: corrected,
  });
  assert.equal(result.status, "REJECT");
  assert.equal(result.reason, "NORMALIZED_BOOK_AGE_OUT_OF_RANGE");
});


test("requires three distinct same-run Symbols before accepting UTC+07 Book normalization", () => {
  const candidates = ["PTT", "KBANK"].map((symbol) => ({
    symbol,
    rawTimestampMs: tickMs + TOPTRADER_BOOK_UTC_PLUS_7_OFFSET_MS,
    nowMs,
    tickTimestampMs: tickMs,
  }));
  const result = normalizeFutureBookTimestampBatch(candidates, 3);
  assert.equal(result.confirmedSymbols, 2);
  assert.equal(result.quorumMet, false);
  assert.ok(result.results.every((entry) => entry.result.status === "REJECT"));
  assert.ok(result.results.every((entry) => entry.result.reason === "UTC_PLUS_7_CONFIRMATION_QUORUM_NOT_MET"));
});

test("does not count repeated frames from one Symbol toward the three-Symbol quorum", () => {
  const candidates = [0, 1, 2].map(() => ({
    symbol: "PTT",
    rawTimestampMs: tickMs + TOPTRADER_BOOK_UTC_PLUS_7_OFFSET_MS,
    nowMs,
    tickTimestampMs: tickMs,
  }));
  const result = normalizeFutureBookTimestampBatch(candidates, 3);
  assert.equal(result.confirmedSymbols, 1);
  assert.equal(result.quorumMet, false);
  assert.ok(result.results.every((entry) => entry.result.reason === "UTC_PLUS_7_CONFIRMATION_QUORUM_NOT_MET"));
});

test("accepts only individually verified candidates after three distinct Symbols confirm in one batch", () => {
  const candidates = ["PTT", "KBANK", "AOT", "ADVANC"].map((symbol) => ({
    symbol,
    rawTimestampMs: tickMs + TOPTRADER_BOOK_UTC_PLUS_7_OFFSET_MS,
    nowMs,
    tickTimestampMs: tickMs,
  }));
  candidates[3].tickTimestampMs = nowMs - 70_000;
  const result = normalizeFutureBookTimestampBatch(candidates, 3);
  assert.equal(result.confirmedSymbols, 3);
  assert.equal(result.quorumMet, true);
  assert.deepEqual(
    result.results.map((entry) => entry.result.status),
    ["NORMALIZED_UTC_PLUS_7", "NORMALIZED_UTC_PLUS_7", "NORMALIZED_UTC_PLUS_7", "REJECT"],
  );
});
