# LUNA TopTrader edge-function source sync

Captured from the active Supabase project on 2026-12-09 (Asia/Bangkok). The SHA-256 values below identify the deployed entrypoint source at capture time, before the branch-only deltas listed below. This branch does not deploy or alter the running functions.

| Function | Active deployed version | Captured deployed entrypoint SHA-256 |
|---|---:|---|
| luna-toptrader-ws-ingest | 20 | 7b385d7cea657389ab367ff5431486e1e6b9607bb63413beafe8a3090fece088 |
| luna-toptrader-market-ingest | 22 | 8a7e9382dc095756ccf568f45d1f2047f13ff1ec0c0689b5adf4a7cabb9645ef |

## Deliberate branch-only deltas

- REST market ingest: fix the priority poll guard. The deployed condition `minute % 5 === 1` matched every configured priority minute. It now skips only full-universe minutes by using `isFullUniverseSweepMinute(minute)` (`minute % 15 === 1`).
- WebSocket diagnostics: add a `priority_chunk` boolean to each chunk summary. This is telemetry only and does not affect event collection, Tick/Book parity, freshness, or acceptance.
- The WebSocket holdings lookup retains the deployed `.gt("qty",0)`, ordering, and `.retry(false)` runtime behavior. The repository splits the query builder and uses a narrowly-scoped TypeScript compatibility assertion because the CI SDK types do not declare the deployed runtime method; query semantics are unchanged.
- `quote-freshness.mjs` is copied unchanged. `priority-symbols.mjs` adds the tested full-sweep-minute predicate next to the existing queue-priority helper.

## Priority polling schedule evidence

The deployed cron schedules are full-universe sweeps at minutes 01, 16, 31, and 46, and priority-only polls at minutes 11, 26, 41, and 56. Supabase request logs confirmed 22 in-market priority requests returned `PRIORITY_INGEST_SKIPPED_FOR_FULL_SWEEP`.

The corrected guard allows the already-configured priority REST data-fetch path to run at its schedule. This is retrieval for open paper holdings, queued paper orders, and verified shadow signal candidates; it does not create, submit, or fill orders.

## Safety boundary

- Draft only; no Supabase Edge Function, cron schedule, database migration, or live service has been deployed by this branch.
- No live orders are created or permitted. The code does not write Raw Prices, Ledger, Orders, Fills, or Portfolio.
- v1.5 Paper Runtime remains paused and unarmed.
- REST public market snapshots remain explicitly tagged observation-only and execution-ineligible. No REST observation is promoted into execution-grade data.
- Existing timestamp freshness, best-bid/ask parity, positive-depth, source-verification, and fail-closed execution gates remain unchanged.
