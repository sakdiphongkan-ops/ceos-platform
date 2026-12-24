/**
 * Strict compatibility normalizer for a documented TopTrader WebSocket Book
 * timestamp regression observed on 2026-12-24.
 *
 * The provider's Tick datetime was true UTC, while same-symbol Book datetime
 * was exactly UTC+07 encoded as if it were UTC. This helper never normalizes
 * unless a fresh Tick for the same symbol independently confirms the corrected
 * Book event time within the existing pair-skew bound.
 *
 * It does not provide a general timezone fallback and must remain fail-closed.
 */
export const TOPTRADER_BOOK_UTC_PLUS_7_OFFSET_MS = 7 * 60 * 60 * 1000;

/**
 * @typedef {Object} NormalizeFutureBookTimestampInput
 * @property {number} rawTimestampMs Provider Book datetime parsed as epoch milliseconds.
 * @property {number} nowMs Current UTC epoch milliseconds from the Edge runtime.
 * @property {number|null} tickTimestampMs Same-symbol Tick event timestamp in epoch milliseconds.
 * @property {number} [maxBookAgeMs]
 * @property {number} [maxTickAgeMs]
 * @property {number} [maxPairSkewMs]
 * @property {number} [futureToleranceMs]
 */

/**
 * @typedef {Object} NormalizeFutureBookTimestampResult
 * @property {"UNCHANGED"|"NORMALIZED_UTC_PLUS_7"|"REJECT"} status
 * @property {number|null} timestampMs
 * @property {number} offsetMs
 * @property {number|null} pairSkewMs
 * @property {number|null} bookAgeMs
 * @property {number|null} tickAgeMs
 * @property {string|null} reason
 */

/**
 * Correct only a Book event that is provably UTC+07 mis-encoded:
 * - raw Book time is future by approximately seven hours;
 * - corrected time is fresh;
 * - a fresh Tick for the same symbol independently confirms the event time;
 * - corrected Book/Tick event skew stays within the existing maximum.
 *
 * @param {NormalizeFutureBookTimestampInput} input
 * @returns {NormalizeFutureBookTimestampResult}
 */
export function normalizeFutureBookTimestamp(input) {
  const maxBookAgeMs = input.maxBookAgeMs ?? 60_000;
  const maxTickAgeMs = input.maxTickAgeMs ?? 60_000;
  const maxPairSkewMs = input.maxPairSkewMs ?? 25_000;
  const futureToleranceMs = input.futureToleranceMs ?? 2_000;
  const rawTimestampMs = input.rawTimestampMs;
  const nowMs = input.nowMs;
  const tickTimestampMs = input.tickTimestampMs;

  const reject = (reason) => ({
    status: "REJECT",
    timestampMs: null,
    offsetMs: 0,
    pairSkewMs: null,
    bookAgeMs: null,
    tickAgeMs: tickTimestampMs == null ? null : nowMs - tickTimestampMs,
    reason,
  });

  if (!Number.isSafeInteger(rawTimestampMs) || !Number.isFinite(nowMs)) {
    return reject("INVALID_PROVIDER_BOOK_TIMESTAMP");
  }

  // Correctly formatted UTC timestamps are never changed.
  if (rawTimestampMs <= nowMs + futureToleranceMs) {
    const pairSkewMs = tickTimestampMs == null
      ? null
      : Math.abs(rawTimestampMs - tickTimestampMs);
    return {
      status: "UNCHANGED",
      timestampMs: rawTimestampMs,
      offsetMs: 0,
      pairSkewMs,
      bookAgeMs: nowMs - rawTimestampMs,
      tickAgeMs: tickTimestampMs == null ? null : nowMs - tickTimestampMs,
      reason: null,
    };
  }

  if (!Number.isSafeInteger(tickTimestampMs)) {
    return reject("FUTURE_BOOK_WITHOUT_SAME_SYMBOL_TICK_REFERENCE");
  }

  const offsetMs = TOPTRADER_BOOK_UTC_PLUS_7_OFFSET_MS;
  const correctedTimestampMs = rawTimestampMs - offsetMs;
  const rawLeadMs = rawTimestampMs - nowMs;
  const bookAgeMs = nowMs - correctedTimestampMs;
  const tickAgeMs = nowMs - tickTimestampMs;
  const pairSkewMs = Math.abs(correctedTimestampMs - tickTimestampMs);

  // The raw lead must be consistent with a seven-hour offset plus a bounded
  // observation age; arbitrary future timestamps are never shifted.
  if (
    rawLeadMs < offsetMs - maxBookAgeMs - futureToleranceMs ||
    rawLeadMs > offsetMs + futureToleranceMs
  ) {
    return reject("FUTURE_BOOK_NOT_UTC_PLUS_7");
  }

  if (
    bookAgeMs < -futureToleranceMs ||
    bookAgeMs > maxBookAgeMs
  ) {
    return reject("NORMALIZED_BOOK_AGE_OUT_OF_RANGE");
  }

  if (
    tickAgeMs < -futureToleranceMs ||
    tickAgeMs > maxTickAgeMs
  ) {
    return reject("TICK_REFERENCE_AGE_OUT_OF_RANGE");
  }

  if (pairSkewMs > maxPairSkewMs) {
    return reject("NORMALIZED_BOOK_TICK_PAIR_SKEW");
  }

  return {
    status: "NORMALIZED_UTC_PLUS_7",
    timestampMs: correctedTimestampMs,
    offsetMs,
    pairSkewMs,
    bookAgeMs,
    tickAgeMs,
    reason: null,
  };
}
