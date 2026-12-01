# LUNA — Single Project Control Center

**As-of:** 2026-12-01 14:52 Asia/Bangkok  
**Project:** LUNA SET/mai 15-minute automated paper-trading system  
**Canonical strategy under test:** `luna-th1h-v1.5.0-qualitygate-research`  
**Pilot capital:** THB 30,000 (simulated only)  
**Operating mode:** PAPER ONLY — live broker execution must remain locked  
**Cost constraint:** No paid plan, paid feed, paid archive, paid hosting, or other new charge.

> This file is the single project index and operating record for LUNA. New LUNA work should update this control center and link the relevant code, migration, PR, test evidence, or blocker here. Keep components modular, but do not create another competing “main LUNA” project or duplicate backlog.

## 1. Executive status

**LUNA is online as a set of services, but it is not yet proven to trade end-to-end even in paper mode.** The market-data ingestion and scheduled paper cycle are running. The current v1.5 pilot heartbeat is fresh and paper-only, but it has produced no fills. The production readiness self-test currently returns `FAIL`; this is a genuine data/research-pipeline failure, not merely a dashboard display issue.

| Area | Verified state at audit | Interpretation |
|---|---|---|
| Supabase project | `LUNA-TH1H`, `ACTIVE_HEALTHY`, ap-southeast-1 | Database reachable |
| Database storage | 477,146,259 bytes / 455 MiB | Above 450 MiB research stop; below 465 MiB paper operational stop and 500,000,000-byte platform reference |
| TopTrader intraday feed | 2,813 ticks in the preceding 30 minutes; all sampled rows had positive, two-sided, non-crossed books with positive sizes | Ingestion works for observed symbols; this does not prove full-universe coverage |
| Shadow bars | Latest persisted 15-minute bar was 12:30 BKK at the 14:36 audit | The first post-lunch 15-minute close was not yet due at the audit time |
| v1.5 paper runtime | `PAUSED`, `paper_only=true`, THB 30,000 cash, zero reserved cash, zero realized P&L, zero fees | Deliberately paused because no matching PAPER-authority experiment exists; no v1.5 fill or ledger record |
| v1.5 OBSERVE experiment | `RUNNING`, mode `OBSERVE`, `orders_allowed=false`, `signal_table_writes_allowed=false` | Remains active for verified 15-minute bar observation only; TopTrader and shadow scheduler jobs remain active |
| v1.5 orders | Two cancelled orders; both `NO_VERIFIED_NEXT_BAR_BOOK`; zero fills | No proven v1.5 execution/fill chain |
| v1.4 legacy runtime | `PAUSED`; legacy positions and ledgers remain | Must not be merged into v1.5 |
| Research dataset | 1,070,017 daily price rows, 927 symbols; latest date 2026-11-18 | Stale for the 2026-12-01 control date |
| Current-price coverage | Dataset manifest reports 11 active-universe symbols with a valid close on the latest date and 919 stale/missing | Not sufficient for a trustworthy current-universe ranking |
| Research ingestion queue | 914 `QUEUED`, 12 `PROCESSED`, 5 `SKIPPED` | Backfill is not completing |
| Current CEOS screen | 20 rows, all allowed, but latest `as_of_date` is 2026-07-31 | No current CEOS screen for the pilot date |
| v1.5 readiness self-test | `overall_status=FAIL`, `integrity=false`, `paper_ready=false`, `live_ready=false` | Fail closed; do not represent the bot as operational |

### What is working

- The Supabase project is reachable and its Edge Functions are deployed and active.
- TopTrader WebSocket/market ingestion and the 15-minute shadow/paper cycle cron jobs have recent successful invocations.
- The v1.5 OBSERVE experiment remains `RUNNING`; TopTrader ingestion and the 15-minute shadow scheduler remain active. The separate paper-live runtime was changed to `PAUSED`, preserving THB 30,000 cash, zero reservations, and zero realized P&L.
- Live execution remains locked. No live broker orders were created.
- Mission Control and LUNA Lab AppDeploy applications are deployed and reachable as separate application records.

### What is not working

- The only two historical v1.5 pilot orders (18 Nov) are `CANCELLED` for `NO_VERIFIED_NEXT_BAR_BOOK`; there are zero queued orders, zero fills and zero v1.5 paper-ledger rows.
- Daily research prices are stale and the current-universe price coverage is extremely incomplete.
- The research worker schedule is disabled while 914 symbol-ingest tasks remain queued.
- The control-plane precompute function is still configured for v1.4, not the v1.5 pilot.
- The forecast-stage producer/consumer contract is inconsistent: the system self-test requires five offsets including day 0, while the current ladder function reads only offsets 10, 5, 3, and 1.
- Storage policy blocks new research writes. A “succeeded” pg_cron invocation only proves that the SQL call returned; it does not prove that the called function returned a business status of `PRECOMPUTED`.

## 2. Canonical architecture

Use one logical system with the following ownership boundaries:

1. **Market ingestion** — TopTrader real-time WebSocket/REST feeds and the existing Supabase ingestion functions. Preserve provider source, event timestamp, bid/ask, sizes, verification status, and raw provenance. Yahoo/public reference quotes remain display/research-only and never become execution-grade.
2. **Research and point-in-time data** — daily prices, dataset manifest, availability timestamps, universe membership, CEOS/fundamental screening, and forecast stages. This layer is currently storage-blocked and stale.
3. **Strategy/control plane** — canonical v1.5 strategy identity, fast state/cache, forecast ladder, gates, sizing and explicit decision reasons. The currently scheduled precompute function is stale and hard-codes v1.4.
4. **Paper execution** — next-bar verified Bid/Ask only, hard risk limits, idempotent order lifecycle, fill model, fees/slippage, and an append-only auditable ledger. Paper execution is allowed only after its own readiness gates pass.
5. **Portfolio and P&L** — the database is the source of truth for cash, positions, fills, realized/unrealized P&L, equity snapshots and audit events. Do not calculate a current mark from stale or display-only prices.
6. **User interface** — Mission Control is the main operational surface; Lab is its research module. Browser state is not a scheduler and must never be required for ingestion or paper execution.

### System-of-record map

| Concern | Canonical source |
|---|---|
| Source code, migrations, tests, change review | [ceos-platform repository](https://github.com/sakdiphongkan-ops/ceos-platform) |
| Production market, research, order, fill and portfolio records | Supabase project `wigzicwgcsrhdummrbjx` |
| Main deployed dashboard | [LUNA Mission Control](https://luna-set-intraday-pilot-lw8ffz.v2.appdeploy.ai/) |
| Research UI | [LUNA Lab](https://luna-lab-fj5of4.v2.appdeploy.ai/) |
| Main app's integrated Lab route | `pages/lab.tsx` in the AppDeploy Mission Control project |
| Current new Control Room implementation | [PR #64 — V1.5 Control Room](https://github.com/sakdiphongkan-ops/ceos-platform/pull/64) |
| Research worker / PIT / archive proposal | [PR #63 — Autonomous research and PIT integrity](https://github.com/sakdiphongkan-ops/ceos-platform/pull/63) |
| Explicit paper-experiment order-authority guard | [PR #66 — Paper experiment authority](https://github.com/sakdiphongkan-ops/ceos-platform/pull/66) |

**Legacy-document warning:** `luna-th1h/README.md` still describes a Railway worker → Supabase → Vercel architecture and THB 1,000,000 initial capital. Those statements are not the current v1.5 pilot configuration. The current pilot uses THB 30,000 simulated capital and observed Supabase-native cron/Edge Function ingestion. Treat the old README as historical until it is reconciled in a reviewed change. The connected Railway account currently exposes no projects; do not create or subscribe to a new Railway service to solve this.

## 3. Root-cause register

### P0 — Research storage governor is holding the research pipeline

- Initial database size at the 14:36 audit: **477,146,259 bytes (455 MiB)**. A 14:51 follow-up measured **477,965,459 bytes (455.8 MiB)**; research writes remain blocked, paper operational writes remain allowed, and the project is still on the Free tier.
- Research-write stop: **471,859,200 bytes (450 MiB)**; the database is about **5.29 MB above** this threshold.
- Paper operational stop: **487,587,840 bytes (465 MiB)**; the paper governor still permits paper operational writes at the audit.
- Platform limit reference: **500,000,000 bytes**; do not use this as a target or attempt to exceed it.
- Current policy: `LUNA_STORAGE_GUARDIAN_V1_20261130`, plan tier `free`.
- The largest relation is `public.luna_research_prices` at about 227.83 MiB. This is the retained raw historical price source and must not be deleted or rewritten as a storage shortcut.

**Required resolution:** remain on the free tier. First complete a verifiable backup and dependency check for any derived-data archive/compaction. Only then may eligible derived research be archived or compacted under an explicit, reviewable retention policy. Never touch raw historical prices, paper ledger, orders, fills, positions, portfolio snapshots, or the paper-only controls. Cloudflare R2 is not enabled, so the archive round-trip proposed in PR #63 is not verified; do not claim it is complete or pay to enable it.

Existing free-tier retention and storage-maintenance jobs are active. Let their documented policy run; do not invent a new DELETE, truncate, quota override, or table drop. Check post-maintenance size and dead-tuple/reuse behavior before changing retention.

### P0 — Daily research dataset is stale and mostly incomplete

The latest ready dataset ends on **2026-11-18**. Its manifest reports only 11 active-universe symbols with a valid close on that latest date and 919 stale/missing. Four symbols are separately named in the manifest as having no valid price history: ACAP, BLISS, GSTEEL and WELL. Do not fill gaps, forward-fill closes, invent data, or silently substitute Yahoo display prices.

The symbol-ingest queue currently has 914 queued tasks, 12 processed and 5 skipped. The scheduled `luna-research-worker-tick-every-5-minutes` cron job is inactive. The daily precompute refuses to start when queued/running/failed ingest symbols remain.

**Required resolution:** after research storage writes are safely restored, validate the daily provider and PIT availability rules, resume the durable worker in bounded batches, retry transient failures, preserve explicit skip/quarantine reasons, and refresh the dataset manifest only after row-level quality checks. Do not lower the freshness or data-quality gate to manufacture coverage.

### P0 — Current CEOS/fundamental screening is missing

`public.luna_ceos_screen_inputs` contains 20 rows for 2026-07-31 and no rows for 2026-12-01. The 20 July rows are not evidence of a current December screen.

**Required resolution:** re-run/refresh the screen from eligible, point-in-time data after the research pipeline is healthy. Keep the published/available timestamp separate from fiscal period end and preserve corrections as later-known vintages.

### P0 — Scheduled precompute is configured for the wrong strategy

`public.luna_precompute_intraday_control_plane()` hard-codes `luna-th1h-v1.4.0-15m-riskgated`. The active pilot and self-test target `luna-th1h-v1.5.0-qualitygate-research`. As a result, even after storage and ingest are fixed, the scheduled precompute still targets the legacy strategy unless deliberately corrected.

The function also returns an explicit business result such as `BLOCKED_STORAGE_GOVERNOR` or `BLOCKED_INCOMPLETE_PRICE_INGEST`. pg_cron can still record the SQL invocation as `succeeded` / `1 row`; that is not the same as a successful precompute.

**Required resolution:** replace the hard-coded strategy with a single canonical configuration reference; persist and surface the returned JSON status and blocker codes; add a regression test that fails when the scheduler's strategy differs from the active v1.5 pilot. Do not simply change the string and claim the pipeline is fixed.

### P0 — Forecast ladder contract is inconsistent

The v1.5 self-test checks for five distinct offsets `10, 5, 3, 1, 0`. The current `luna_get_forecast_ladder(text,date,integer)` function filters only `10, 5, 3, 1`. Agree on the intended five-stage contract, then align producer, consumer, self-test and UI. A missing stage must remain an explicit blocker.

### P0 — No v1.5 execution proof

At audit, the v1.5 runtime was `RUNNING` and `paper_only=true` with THB 30,000 cash, but had zero fills. Its two orders were cancelled as `NO_VERIFIED_NEXT_BAR_BOOK`. Do not call this a successful paper-trading bot yet.

**Required resolution:** on a real SET/mai session, observe a completed 15-minute signal bar, a subsequent verified next-bar two-sided book inside the 60-second freshness window (future tolerance at most 2 seconds), risk-approved paper order, fill with the actual source quote timestamp, ledger/cash/position update, and matching portfolio/P&L snapshot. Capture trace IDs and timestamps at every transition. Never use synthetic fixtures as production proof.

### P0 — v1.5 OBSERVE / PAPER order-authority contract is contradictory

A follow-up configuration audit on 2026-12-01 found a safety-critical mismatch that must be resolved before v1.5 can be called an executable paper strategy:

- `luna_strategy_versions` describes `luna-th1h-v1.5.0-qualitygate-research` as **OBSERVE-only** and explicitly says **no order routing**.
- Its new experiment `LUNA-15M-QUALITYGATE-V15` is `mode=OBSERVE`, with `orders_allowed=false` and `signal_table_writes_allowed=false`; it requires 50 verified bars and a separate strategy audit.
- At the first audit, the v1.5 binding contradicted the OBSERVE experiment (`orders_allowed=true`, `paper_orders_allowed=true`). **This was corrected during the 2026-12-01 follow-up:** both binding flags are now `false`; `live_execution_allowed` remains `false`. The existing cycle guard returned `BLOCKED_STRATEGY_NOT_APPROVED_FOR_PAPER` with no orders or fills. The paper-live runtime was then set to `PAUSED`; the separate OBSERVE experiment remains `RUNNING`.
- A separate runtime, `LUNA-PAPER-LIVE-15M-V15-PILOT`, was initially marked `RUNNING` with THB 30,000 simulated cash, but it had no matching PAPER-authority experiment. It was deliberately set to `PAUSED` during the follow-up; the cash and history were preserved. A runtime heartbeat never overrides the OBSERVE experiment's order prohibition.
- The old v1.4 `LUNA 15m Verified Bid-Ask Paper Run` experiment record says RUNNING, while its associated runtime is PAUSED. This is another experiment-vs-runtime status divergence.

**Current mitigation:** v1.5 binding order permissions have been set to `false` to match the existing OBSERVE protocol. Post-change verification found two historical cancelled orders, zero queued orders, zero fills, zero v1.5 paper-ledger rows, THB 30,000 cash and zero reserved cash; these were not modified. The cycle guard returned `BLOCKED_STRATEGY_NOT_APPROVED_FOR_PAPER` on a direct test. No real-money orders or broker configuration were involved.

**Defense-in-depth repair applied:** migration `20261201075200_luna_paper_experiment_authority_guard_v1` adds a second BEFORE INSERT/UPDATE trigger that requires an exact matching `experiment_code + strategy_version` record in `luna_live_experiments`, status `RUNNING`, mode `PAPER`, `paper_only=true`, explicit `orders_allowed=true`, and no live permissions before a new order or fill transition. It was applied to the production Supabase project and directly tested: the orphaned v1.5 runtime was rejected with `LUNA_PAPER_EXPERIMENT_AUTHORITY_MISSING`; the test insert was rolled back and persisted no row. The source migration is tracked in [PR #66](https://github.com/sakdiphongkan-ops/ceos-platform/pull/66). Cancellation/rejection remains permitted to release reservations.

**Remaining release gate:** create a separate, reviewed PAPER experiment only after the v1.5 OBSERVE gate has 50 verified bars and passes its quality audit. No paper order authority is currently granted to v1.5. Preserve legacy rows; do not infer authority from a runtime heartbeat.

If/when a distinct paper-execution experiment is approved, give it a separate explicit experiment identity/protocol, test its risk and order invariants independently, and require a reviewed configuration change. Do not rewrite historical orders, positions, or runtime rows to make statuses agree.

### P0 — The 50-verified-bar prerequisite is not met; there are no shadow decisions

A live-data read at 2026-12-01 14:46 Bangkok found 6,887 persisted 15-minute bars over the rolling ten-day query window across 839 symbols and 20 unique bar-end timestamps. The maximum per-symbol history was 20 bars, the median was 6, and **zero symbols had 50 bars**. Within the v1.5 runtime-linked session there were 3,962 bars across 790 symbols and 11 bar-end timestamps on 2026-12-01. The last-ten-day shadow-decision table contained **zero rows**.

**Required resolution:** continue collecting genuine verified intraday bars through the existing no-cost TopTrader/shadow pipeline and retain their source timestamps/session provenance. Do not reconstruct 15-minute bars from daily candles, backfill made-up trades, reduce the 50-bar history gate, or insert synthetic decisions. The v1.5 OBSERVE experiment remains non-executable until enough real bar history and independent quality-gate evidence exist.

### P0 — The current generic self-test is not a valid v1.5 intraday acceptance test

`public.luna_system_self_test(strategy,date)` currently gates on daily fast cache/state, monthly forecast-stability stages, CEOS rows for the date, and `month_closed`. The forecast helper only returns offsets 10/5/3/1 while the self-test requires 10/5/3/1/0. Those checks do not directly certify the current v1.5 15-minute strategy's required 50 verified bars, EMA8/20/50, 4/16-bar momentum, ATR14 overextension, feed provenance, book freshness/depth, no-lookahead, or its OBSERVE-only/no-order contract.

**Required resolution:** retain this test as a research/monthly-control-plane test, and create a separate v1.5 intraday readiness test whose inputs and outputs match the actual OBSERVE protocol. It must report the exact blocker and must not return PAPER_READY or imply order authority while `orders_allowed=false`. Do not change `month_closed`, synthesize forecast stages, insert CEOS rows, or relax gates solely to turn the current self-test green.

The broker adapter being `UNCONFIGURED` is expected while the live broker is locked. Do not configure a broker or add credentials to make a paper-readiness dashboard green; broker configuration is a live-execution concern, not a prerequisite for this OBSERVE-only experiment.

### P1 — Legacy v1.4 positions are not reconciled

The verified v1.4 runtime is PAUSED and contains 42 open positions. At audit, 0/42 had a latest TopTrader two-sided book meeting the 60-second freshness condition. A separate older v1.4 runtime also retains 33 non-zero positions. Do not merge these positions into the v1.5 pilot, mark them from stale prices, or restart either old runtime. Reconcile each legacy experiment independently using its fills and verifiable current marks.

### P1 — UI and project branches are fragmented

- AppDeploy Mission Control and AppDeploy LUNA Lab are separate deployed apps; Mission Control embeds Lab through its `/lab` route.
- The new repository-based Control Room is PR #64. It is open and not merged; its Vercel preview is not the production alias. The PR reports code/Playwright checks passing but still requires a live-session feed/bar/fill validation.
- PR #63 is still draft; archive upload/restore is pending and the research/legacy portfolio conditions are unresolved.

Keep one canonical project with linked components. Do not merge the PRs or change production aliases just to make the project look complete. Merge only after the operational acceptance criteria in section 5 are demonstrated.

### P1 — Security warnings need a deliberate review

The Supabase advisor reported 35 anonymous-access policy warnings across cron and LUNA tables, plus leaked-password protection disabled. Review every affected table's intended role and actual API access before changing policies. Do not blanket-disable anonymous policies: first verify Mission Control, Edge Function and service-role access paths, then add regression tests for authorized and unauthorized access. No credentials or secret values belong in this document.

## 4. Duplicate / stale work disposition

| Item | Disposition |
|---|---|
| LUNA Mission Control AppDeploy app | Keep as the currently deployed dashboard; link this as the main entry point |
| LUNA Lab AppDeploy app | Keep as the research module and compatibility target; do not delete while Mission Control embeds it |
| Repository PR #64 | Keep open for review; it contains the newer evidence-backed Control Room UI, not yet production |
| Repository PR #63 | Keep draft; it contains queue/PIT/archive work but still has unresolved archive and operational gates |
| v1.4 runtimes and holdings | Keep paused and isolated; preserve all ledger/position history |
| Older Railway worker architecture | Treat as legacy documentation until reconciled; no new paid Railway service |
| Research-only derived caches | Retain according to the free-tier policy; archive/compact only after backup and dependency checks |
| Raw prices and core paper records | Immutable for this recovery; do not delete or rewrite |

Do not close or delete older PRs just because they appear redundant. Compare their commits and dependencies first, then supersede them explicitly in the PR history.

## 5. Definition of “usable” — release acceptance gates

LUNA is considered operational for paper trading only when **all** of these are evidenced in the same canonical v1.5 strategy/session:

1. **Storage:** database is below the research-write stop with safe headroom; guardian reports research writes allowed; no paid upgrade or quota override.
2. **Research ingest:** the required symbol queue has no unexplained queued/running/failed backlog; latest price data is fresh; manifest and row-level OHLC checks pass; source and availability timestamps are preserved.
3. **Universe and CEOS:** the active SET/mai denominator is explicit; current-date CEOS/fundamental inputs exist with allowed/rejected reasons; no survivorship claim without historical membership evidence.
4. **Forecast/control plane:** v1.5 precompute actually runs; the five-stage forecast contract is consistent; fast cache and fast live state meet the self-test requirements; all blocker codes are visible.
5. **Market evidence:** unique verified two-sided books meet the configured >=80% active-universe readiness threshold, tick/book timestamps match within 25 seconds, book/tick age <=60 seconds, future tolerance <=2 seconds, and no stale/duplicate/crossed/zero-size evidence passes.
6. **Paper-only execution:** mode remains `paper`; live broker execution remains false/locked; risk caps, cash reservation, idempotency and order invariants pass.
7. **End-to-end proof:** at least one naturally occurring, correctly sourced v1.5 paper order is filled using the next eligible verified bar/book; the order, fill, fee/slippage, cash, position, ledger, audit trace and P&L reconcile.
8. **Portfolio:** all holdings are counted; only verified current marks are used; missing marks produce an explicit unavailable state, never estimated P&L.
9. **Observability:** Mission Control shows real backend readiness and the exact blocker; cron “succeeded” is not presented as business success unless the returned payload is `ok=true` and the expected postconditions hold.
10. **Regression and soak:** offline market-audit fixtures pass (including stale/missing/future/duplicate/crossed/zero-size/mismatched-book cases); production paper path completes a seven-day monitored soak without integrity, risk, or reconciliation breaches.

The current audit does **not** pass gates 1–4, 7 and 10. Do not describe the bot as ready until evidence changes.

## 6. Prioritized execution plan — no-cost path

1. Preserve the current state and export/verify backups for any eligible derived records before any storage compaction. Keep raw prices and all core paper records untouched.
2. Diagnose the existing retention jobs and actual disk headroom. Use only existing free-tier retention/rollup mechanisms after dependency verification. If a verified backup/archive path is unavailable, stop destructive cleanup rather than risk source data.
3. Correct the v1.4/v1.5 precompute configuration and unify the five-stage forecast contract in code, migration, self-test and UI.
4. Restore the research worker only after the storage governor permits writes; process queued symbols in small, observable batches, preserving source failures and symbol exclusions.
5. Refresh daily prices and CEOS screening with point-in-time timestamps; rebuild the v1.5 fast state/cache and forecast stages; run the self-test and require `PAPER_READY` (not merely cron success).
6. Observe the next full intraday session from live feed to 15-minute bar to verified next-bar book to paper fill and ledger reconciliation. Keep live execution disabled.
7. Reconcile legacy portfolios separately; then review PR #64 and PR #63 dependencies, run all checks, and update the single control center with evidence and final disposition.

**Cost rule:** no Supabase Pro/compute add-on, no paid SET/SETTRADE/TopTrader feed, no R2 paid setup, no Railway service, no new paid monitoring, and no paid model/API usage. If the free path cannot meet storage or data requirements, report the exact constraint and stop safely; do not incur a charge automatically.

## 7. Guardrails that must never be weakened

- Paper-only; `live_execution_allowed=false`; no live orders, no arming, no kill-switch override, and no broker credentials.
- Never fabricate, interpolate, forward-fill, or silently substitute market prices.
- Keep raw provider event timestamps and provenance; a generated/server timestamp is not an event timestamp.
- Keep candidate decisions, emitted signals, orders, fills and ledger events distinct.
- Never value a holding from average cost or a display-only quote when verified marks are absent.
- Do not alter raw historical prices, `luna_orders`, `luna_fills`, `luna_paper_trade_ledger`, paper positions, cash, portfolio snapshots or execution mode during research cleanup.
- Do not delete a research table before backup, dependency checks, archive readback/hash verification, and an explicit retention record.
- Preserve out-of-sample and holdout separation; no look-ahead, no symbol substitution to satisfy a top-K gate, and no strategy promotion based on a single backtest score.

## 8. Evidence and change log

- **2026-12-01 production audit:** Supabase project `wigzicwgcsrhdummrbjx`; storage/readiness/runtime/table/cron checks were inspected through connected Supabase tools. Initial audit was read-only.
- **2026-12-01 follow-up safety repair:** changed only the v1.5 strategy-binding fields `orders_allowed` and `paper_orders_allowed` from `true` to `false` to match the existing OBSERVE experiment. Direct cycle test returned `BLOCKED_STRATEGY_NOT_APPROVED_FOR_PAPER`; the two existing cancelled orders, zero queued orders, zero fills, zero ledger rows, THB 30,000 cash and zero reservation remained unchanged. No raw price or core portfolio/order history was modified.
- **2026-12-01 intraday evidence:** rolling ten-day window had 20 distinct 15-minute bar timestamps, max 20 bars per symbol (median 6), no symbol with 50 bars and zero shadow-decision rows. The OBSERVE 50-bar gate is not met.
- **2026-12-01 order-authority hardening:** applied migration `20261201075200_luna_paper_experiment_authority_guard_v1`; a database trigger now requires an exact RUNNING PAPER experiment and explicit order permission. Direct insert test for the current orphaned OBSERVE runtime was blocked and rolled back; source is tracked in PR #66.
- **2026-12-01 runtime reconciliation:** marked the unapproved `LUNA-PAPER-LIVE-15M-V15-PILOT` runtime `PAUSED`; preserved its THB 30,000 cash, zero reservations, zero realized P&L, and all existing order/ledger history. The distinct OBSERVE experiment and TopTrader/shadow scheduled jobs remain active.
- **2026-12-01 repository review:** PR #64 is open/ready for review; PR #63 is open/draft. Neither is merged by this control-center change.
- **2026-12-01 app review:** Mission Control and Lab AppDeploy apps are deployed; primary Mission Control source embeds Lab. No new hosting or paid service was created.
- **2026-12-01 centralization:** this document is the single index for the LUNA project, current blockers, guardrails, component links and acceptance criteria.

**Next status update belongs in this file and must include timestamped evidence, not an unverified “fixed/ready” label.**
