# LUNA TopTrader edge-function source sync

Captured from active Supabase project on 2026-12-09 (Asia/Bangkok). This branch mirrors the code currently deployed, with one reviewed scheduler-guard correction. It does not deploy or alter the running functions.

| Function | Active deployed version | Captured source SHA-256 |
|---|---:|---|
| luna-toptrader-ws-ingest | 20 | 7b385d7cea657389ab367ff5431486e1e6b9607bb63413beafe8a3090fece088 |
| luna-toptrader-market-ingest | 22 | 8a7e9382dc095756ccf568f45d1f2047f13ff1ec0c0689b5adf4a7cabb9645ef |

## Priority polling schedule correction

The deployed cron schedules are full-universe sweeps at minutes 01, 16, 31, and 46, and priority-only polls at minutes 11, 26, 41, and 56. The deployed implementation skipped priority work whenever the minute modulo 5 equaled 1, which matches every priority schedule minute. Supabase request logs confirmed 22 in-market priority requests returned `PRIORITY_INGEST_SKIPPED_FOR_FULL_SWEEP`.

This branch changes the guard to recognize only full-sweep minutes (minute modulo 15 equals 1), so the priority schedule can run at its configured times.

## Safety boundary

The correction only enables the already-configured priority REST data-fetch path for open paper holdings, queued paper orders, and verified shadow signal candidates. It does not create, submit, or fill orders; does not arm paper execution; and does not modify Raw Prices, Ledger, Orders, Fills, or Portfolio. Existing timestamp freshness, best-bid/ask parity, positive-depth, and source-verification gates remain unchanged.

REST public market snapshots remain explicitly tagged observation-only and execution-ineligible unless the strict verified execution gate is met. This branch does not promote REST observations into execution-grade data.
