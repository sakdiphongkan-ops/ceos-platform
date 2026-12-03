# LUNA — Single Project Control Center

**As-of:** 2026-12-03 12:48 Asia/Bangkok  
**Project:** LUNA SET/mai 15-minute automated paper-trading system  
**Canonical strategy under test:** `luna-th1h-v1.5.0-qualitygate-research`  
**Pilot capital:** THB 30,000 (simulated only)  
**Operating mode:** PAPER ONLY — live broker execution must remain locked  
**Cost constraint:** No paid plan, paid feed, paid archive, paid hosting, or other new charge.

> This file is the single project index and operating record for LUNA. New LUNA work should update this control center and link the relevant code, migration, PR, test evidence, or blocker here. Keep components modular, but do not create another competing “main LUNA” project or duplicate backlog.

## 1. Executive status

**LUNA v1.5 is now OBSERVE_READY for the latest verified 15-minute session, but it is not PAPER_READY and does not have order authority.** The real quality gate is producing auditable candidates from verified TopTrader bars, and the repaired readiness API has no current OBSERVE blockers. A separate paper runtime remains PAUSED and its five-minute Paper Cycle cron is disabled. The system has not produced a v1.5 paper fill; do not equate OBSERVE_READY with a completed paper-trading bot.

| Area | Verified state at audit | Interpretation |
|---|---|---|
| Supabase project | `LUNA-TH1H`, `ACTIVE_HEALTHY`, ap-southeast-1 | Database reachable |
| Database storage | 469,683,347 bytes / 447.92 MiB; Free tier | Below the 450 MiB research stop by about 2.08 MiB, but still in WARNING; derived research writes must remain tightly bounded |
| TopTrader intraday feed | 1,891 verified two-sided books across 418 symbols in the 30-minute window at 12:38 BKK; latest 15m bar at 12:30 BKK had 330 verified symbols | Feed and source authorization are working for observed symbols; this does not prove full-universe coverage |
| Shadow bars | 19,034 verified 15m bar rows over the rolling 10-day window, 891 symbols, 55 bar-end timestamps; 123 symbols have at least 50 bars | Current history meets the v1.5 per-symbol 50-bar gate for a subset of the universe |
| v1.5 paper runtime | `PAUSED`, `paper_only=true`, THB 30,000 cash, zero reserved cash, zero realized P&L, zero fees | Deliberately paused because no matching PAPER-authority experiment exists; no v1.5 fill or ledger record |
| v1.5 OBSERVE experiment | `RUNNING`, mode `OBSERVE`, `orders_allowed=false`, `signal_table_writes_allowed=false` | Remains active for verified 15-minute observation only; latest engine had 118 history-eligible symbols and 18 BUY / 17 SELL candidates |
| v1.5 orders | Two cancelled orders; both `NO_VERIFIED_NEXT_BAR_BOOK`; zero fills | No proven v1.5 execution/fill chain |
| v1.4 legacy runtime | `PAUSED`; legacy positions and ledgers remain | Must not be merged into v1.5 |
| Research dataset | 1,081,995 daily price rows, 927 symbols; latest date 2026-12-02 | Freshness is current to the last completed session; manifest reports 861 valid closes among 929 active symbols |
| Current-price coverage | 861 / 929 active symbols have a valid close on 2026-12-02; 68 stale/missing and 4 active symbols have no valid history | Better coverage, but still not a full-universe ranking |
| Research ingestion queue | 925 `PROCESSED`, 6 `SKIPPED`, zero `QUEUED` / `RUNNING` / `FAILED` | Queue is clear; skips are explicit source-coverage or delisting exceptions |
| Current CEOS screen | 20 rows, all allowed, but latest `as_of_date` is 2026-07-31 | No current CEOS screen for the pilot date |
| v1.5 intraday readiness | `OBSERVE_READY`, zero blockers; 118 eligible symbols, 123 symbols with 50-bar history, 330 current verified-bar symbols | OBSERVE quality gate is ready for the audited session; `paper_ready=false`, `orders_allowed=false`, `live_execution_allowed=false` |

### What is working

- The Supabase project is reachable and its Edge Functions are deployed and active.
- TopTrader WebSocket/market ingestion and the 15-minute shadow/paper cycle cron jobs have recent successful invocations.
- The v1.5 OBSERVE experiment remains `RUNNING`; the latest authoritative engine and readiness API agree on 118 eligible symbols and no OBSERVE blockers. The separate paper-live runtime remains `PAUSED`, preserving THB 30,000 cash, zero reservations, zero realized P&L and zero fees.
- Live execution remains locked. No live broker orders were created.
- Mission Control and LUNA Lab AppDeploy applications are deployed and reachable as separate application records.
- The v1.5 readiness payload mismatch is fixed in production by migration `20261203054051_luna_v15_readiness_engine_payload_contract_v1`; PR #70 has all four CI workflows passing.
- A verified monthly-factor archive allowed a guarded prune of 51 months before 2026-01-01; both affected tables were vacuumed/analyzed and now show zero dead tuples.

### What is not working

- The only two historical v1.5 pilot orders (18 Nov) are `CANCELLED` for `NO_VERIFIED_NEXT_BAR_BOOK`; there are zero queued orders, zero fills and zero v1.5 paper-ledger rows.
- Daily research prices are current through 2026-12-02 but 68 active symbols still lack a valid close on that date and four active symbols have no valid history.
- The legacy symbol-ingest worker schedule remains disabled because its backlog is cleared and storage headroom is limited; the active TopTrader ingest and v1.5 shadow jobs continue.
- The separate monthly research precompute still hard-codes v1.4; it is a legacy monthly-research path and must not be switched blindly to v1.5, whose intraday quality gate is driven by the 15m shadow scheduler.
- The forecast-stage producer/consumer contract is inconsistent: the system self-test requires five offsets including day 0, while the current ladder function reads only offsets 10, 5, 3, and 1.
- Storage policy currently allows research writes but headroom is only about 2.08 MiB before the 450 MiB stop. Do not start large research jobs. A “succeeded” pg_cron invocation still does not prove that the returned business status is successful.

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

- Latest database size at audit: **469,683,347 bytes (447.92 MiB)** on the Free tier. Research writes are allowed, but only about **2.08 MiB** of headroom remains before the 450 MiB stop. The 450 MiB threshold is a stop line, not a target.
- Research-write stop: **471,859,200 bytes (450 MiB)**; the database is now below it, but still close enough that new bulk research writes could stop the pipeline again.
- Paper operational stop: **487,587,840 bytes (465 MiB)**; the paper governor still permits paper operational writes at the audit.
- Platform limit reference: **500,000,000 bytes**; do not use this as a target or attempt to exceed it.
- Current policy: `LUNA_STORAGE_GUARDIAN_V1_20261130`, plan tier `free`.
- The largest relation is `public.luna_research_prices` at about 252.91 MiB. This is the retained raw historical price source and must not be deleted or rewritten as a storage shortcut.

**Completed no-cost retention work:** PR #68 archived stale M1 volume bars into a private Supabase Storage bucket with gzip, SHA-256 readback, row-count verification and explicit restore; the M1 source table is now empty and seven archive dates are represented by verified manifests. Separately, 56 monthly factor/rank archives exist. A guarded prune removed only months before 2026-01-01 after a fresh precheck showed all 51 months had matching row counts, factor/rank source MD5, verified manifests, existing objects and exact compressed sizes; zero formula runs were using those months. The prune removed 43,420 factor rows and 43,381 rank rows.

**Post-prune maintenance:** ordinary `VACUUM (ANALYZE)` was run on the two derived factor/rank tables. Dead tuples fell to zero; no `VACUUM FULL`, table rewrite or quota upgrade was used. The reported database size remains about 447.92 MiB because ordinary vacuum primarily makes space reusable. Keep large research writes paused/limited until there is safe headroom.

**Unresolved archive exception:** January 2026 has 921 factor rows and 921 rank rows both online and in the archive, but current source MD5 values differ from the stored manifest values. Its archive object exists and its compressed size matches; however, do not prune January 2026 or months after it based on the current manifest until the hash discrepancy is explained and a fresh readback/source verification succeeds. May 2026 remains within the online retention window. Never touch raw historical prices or core paper tables.

Existing free-tier retention and storage-maintenance jobs are active. Do not invent a new DELETE, truncate, quota override or table drop. Monitor current table sizes and dead-tuple reuse. Do not run `VACUUM FULL` while storage headroom is tight.

### P0 — Daily research dataset is stale and mostly incomplete

The latest ready dataset ends on **2026-12-02**. The manifest reports 861 valid closes of 929 active symbols on that date, 68 stale/missing and four symbols without valid price history: ACAP, BLISS, GSTEEL and WELL. AKS is now inactive following the SET delisting notice (last trade 2026-10-22; delisting effective 2026-10-23); its historic price rows remain intact. Do not fill gaps, forward-fill closes, invent data, or silently substitute display-only quotes.

The symbol-ingest queue currently has 925 `PROCESSED` and 6 `SKIPPED`, with zero `QUEUED`, `RUNNING` or `FAILED`. The legacy symbol-ingest cron remains inactive; the queue is clear, while the separate operational health/inventory worker has completed 725 health audits and 29 dataset inventory audits. Keep the worker backlog distinction explicit; do not enable an unrelated worker just to make the scheduler look active.

**Remaining resolution:** maintain daily price freshness and retry only legitimate source gaps; preserve the four no-history exclusions and other explicitly skipped symbol reasons. Do not lower data-quality gates to manufacture coverage.

### P0 — Current CEOS/fundamental screening is missing

`public.luna_ceos_screen_inputs` still contains only 20 rows for 2026-07-31; it has no current December screen. This remains a blocker for the separate monthly/fundamental strategy path, but it is not a required input to the current v1.5 intraday EMA/Momentum/ATR OBSERVE quality gate.

**Required resolution:** refresh CEOS from eligible point-in-time source data before any monthly/fundamental strategy uses it. Keep publication/availability timestamp separate from fiscal period end and preserve corrections as later-known vintages. Do not insert synthetic CEOS rows to unblock the 15m observer.

### P0 — Scheduled precompute is configured for the wrong strategy

`public.luna_precompute_intraday_control_plane()` hard-codes `luna-th1h-v1.4.0-15m-riskgated`. The active pilot and self-test target `luna-th1h-v1.5.0-qualitygate-research`. As a result, even after storage and ingest are fixed, the scheduled precompute still targets the legacy strategy unless deliberately corrected.

The function also returns an explicit business result such as `BLOCKED_STORAGE_GOVERNOR` or `BLOCKED_INCOMPLETE_PRICE_INGEST`. pg_cron can still record the SQL invocation as `succeeded` / `1 row`; that is not the same as a successful precompute.

**Disposition:** keep this daily control-plane function explicitly classified as a legacy v1.4 monthly-research precompute. The current v1.5 intraday pipeline is separate and uses `luna_run_15m_shadow_scheduler()` → `luna_run_15m_shadow_cycle_v2()` → `luna_materialize_15m_qualitygate_v1()`. Do not repoint the legacy daily function or manufacture missing fast cache/PIT/forecast rows to make it appear to be v1.5. If the monthly strategy is consolidated later, change it through a separately tested migration and consumer-contract update.

### P0 — Forecast ladder contract is inconsistent

The legacy monthly forecast ladder still has a producer/consumer mismatch: the monthly self-test expects offsets `10, 5, 3, 1, 0`, while the current helper returns `10, 5, 3, 1`. Keep this as a separate monthly-research blocker. It is not the current v1.5 intraday quality-gate contract; do not synthesize a day-0 stage or use the monthly self-test as the v1.5 15m readiness oracle.

### P0 — No v1.5 execution proof

The v1.5 runtime remains `PAUSED` with THB 30,000 cash, zero reservations and zero realized P&L/fees. The two historical orders from 18 November are both cancelled for `NO_VERIFIED_NEXT_BAR_BOOK`; there are no queued orders, fills or v1.5 ledger rows. The separate OBSERVE experiment is running and the latest quality-gate output is OBSERVE_READY, but no paper-execution authority has been granted.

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

### P0 — The v1.5 OBSERVE readiness contract was misreading the engine payload (fixed)

The v2 engine writes `eligible_symbols_50_verified_bars`, while the readiness API originally read only `eligible_symbols`. This made a real non-zero eligible count appear as zero and returned a false `INSUFFICIENT_15M_HISTORY` blocker. Migration `20261203054051_luna_v15_readiness_engine_payload_contract_v1` now prefers the authoritative v2 field and validates that the matching experiment remains RUNNING/OBSERVE with paper/order/live permissions false.

**Production verification on 2026-12-03 12:40 Bangkok:** `luna_get_15m_shadow_readiness()` returned `OBSERVE_READY`, no blockers, 118 eligible symbols, 123 symbols with at least 50 verified bars in the rolling 10-day window, 330 verified symbols on the latest 12:30 bar, and 18 BUY / 17 SELL candidates. The response explicitly states `paper_ready=false`, `orders_allowed=false`, `live_execution_allowed=false`; no orders were created. The source migration is in [PR #70](https://github.com/sakdiphongkan-ops/ceos-platform/pull/70), whose four CI workflows all passed.

**Current interpretation:** the v1.5 OBSERVE history gate is met for a subset of symbols; the bot is not PAPER_READY. Do not reduce the 50-bar rule or infer paper authority from OBSERVE_READY.

### P1 — The generic monthly self-test is not the v1.5 intraday readiness oracle

`public.luna_system_self_test(strategy,date)` still gates on daily fast cache/state, monthly forecast-stability stages, CEOS rows for the date and `month_closed`. Keep it for the legacy monthly-research path only. The current v1.5 15m readiness API now reads the authoritative engine payload and verifies the OBSERVE experiment contract; it returns `OBSERVE_READY` for the latest session. Do not change `month_closed`, synthesize forecast stages or insert CEOS rows solely to make the generic monthly test green.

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
| Repository PR #64 | Keep open for review; it contains the newer evidence-backed Control Room UI; production alias remains unchanged |
| Repository PR #63 | Keep draft; durable queue/PIT/archive work is partially applied; legacy research/data-quality and execution gates remain |
| Repository PR #66 | Keep open; explicit PAPER experiment authority database guard is applied and directly tested |
| Repository PR #67 | Keep open; authoritative v1.5 quality-gate engine/scheduler migration is applied; CI passed |
| Repository PR #68 | Keep open; private M1 archive/restore/prune implementation and verified manifests are applied in production |
| Repository PR #69 | Keep open; AKS delisting correction and queue/manifest update are applied in production |
| Repository PR #70 | Keep open; v1.5 readiness payload contract fix is applied in production; all four CI workflows passed |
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

The current audit passes the **OBSERVE-only** v1.5 history/feed/readiness gate for the latest session, but does **not** pass full PAPER release gates 1–3, 6–7 and 10. Storage headroom is very small, daily universe coverage remains partial, CEOS is stale for the monthly strategy, no separate PAPER experiment has been authorized, and no natural paper fill has been reconciled. Do not describe the bot as a working paper-trading bot yet.

## 6. Prioritized execution plan — no-cost path

1. Preserve the current state and use only verified archive manifests/readback before any derived-data compaction. Raw daily prices and all core paper records remain immutable.
2. Maintain Free-tier headroom: M1 volume bars are privately archived and pruned after hash/readback verification; monthly factors/ranks before 2026-01-01 are archived and pruned after all 51 months passed source-hash, row-count, object-existence and size checks. January 2026 remains online because its factor/rank MD5s differ from the archive manifest. After the safe prune, ordinary `VACUUM (ANALYZE)` reduced dead tuples to zero; database size is still 447.92 MiB. Do not start bulk research writes or run `VACUUM FULL`.
3. Keep the v1.4 monthly precompute and forecast-stage mismatch classified as legacy research work; do not switch it to v1.5 without a separate tested migration.
4. Maintain daily price freshness and resolve only the 68 stale/missing active-symbol prices and four explicit no-history exceptions using legitimate provider data. The symbol queue is already clear (925 processed, 6 skipped).
5. Refresh CEOS point-in-time inputs for the monthly/fundamental path; do not inject them into the 15m quality gate.
6. Continue observing the live v1.5 15m pipeline with the 50-bar minimum and current verified-book provenance. Keep its OBSERVE experiment running and its order flags false.
7. Only after safe storage headroom, full required market coverage, and a separately reviewed PAPER experiment exists, run a paper-only end-to-end order/fill/ledger reconciliation. Do not enable live execution.
8. Reconcile legacy v1.4 portfolios separately; keep all app/repository changes linked through this control center and review PR #64, #66–#70 without auto-merging unresolved branches.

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

- **2026-12-03 production audit:** Supabase project `wigzicwgcsrhdummrbjx`; current database size 447.92 MiB on Free tier, research writes allowed but with only about 2.08 MiB of headroom before the 450 MiB stop.
- **2026-12-01 follow-up safety repair:** changed only the v1.5 strategy-binding fields `orders_allowed` and `paper_orders_allowed` from `true` to `false` to match the existing OBSERVE experiment. Direct cycle test returned `BLOCKED_STRATEGY_NOT_APPROVED_FOR_PAPER`; the two existing cancelled orders, zero queued orders, zero fills, zero ledger rows, THB 30,000 cash and zero reservation remained unchanged. No raw price or core portfolio/order history was modified.
- **2026-12-03 intraday evidence:** rolling ten-day window had 19,034 verified 15-minute bars across 891 symbols and 55 bar-end timestamps; 123 symbols had at least 50 bars. Latest 12:30 BKK bar had 330 verified symbols; engine snapshot showed 118 history-eligible symbols and the latest quality gate wrote 35 decisions (18 BUY, 17 SELL).
- **2026-12-01 order-authority hardening:** applied migration `20261201075035_luna_paper_experiment_authority_guard_v1`; a database trigger now requires an exact RUNNING PAPER experiment and explicit order permission. Direct insert test for the current orphaned OBSERVE runtime was blocked and rolled back; source is tracked in PR #66.
- **2026-12-03 readiness contract repair:** applied migration `20261203054051_luna_v15_readiness_engine_payload_contract_v1`. The API now reads the authoritative `eligible_symbols_50_verified_bars` payload and returns `OBSERVE_READY` with no blockers (118 eligible symbols) while keeping paper/live order permissions false. PR #70 CI passed (LUNA 2.0 CI, LUNA-TH1H CI, CEOS Platform Build, Next.js Security Upgrade CI).
- **2026-12-03 paper-cycle control:** disabled only cron job `luna-paper-v15-pilot-cycle` (job 36) because its runtime is intentionally PAUSED and no PAPER-authority experiment exists. TopTrader market/priority/WebSocket ingestion and the v1.5 shadow scheduler remain active.
- **2026-12-03 safe archive compaction:** after a fresh precheck, pruned only verified monthly factor/rank archives before 2026-01-01: 43,420 factor rows and 43,381 rank rows across 51 months. Raw daily prices and core paper tables were not touched. Ordinary `VACUUM (ANALYZE)` on both derived tables reduced dead tuples to zero; database remains about 447.92 MiB because normal vacuum primarily makes space reusable.
- **2026-12-03 archive exception:** January 2026 has 921 factor and 921 rank source rows, but the current source MD5s do not match its manifest. January 2026 and later months remain online; no prune was attempted for that range.
- **2026-12-01 runtime reconciliation:** marked the unapproved `LUNA-PAPER-LIVE-15M-V15-PILOT` runtime `PAUSED`; preserved its THB 30,000 cash, zero reservations, zero realized P&L, and all existing order/ledger history. The distinct OBSERVE experiment and TopTrader/shadow scheduled jobs remain active.
- **2026-12-03 repository review:** PR #63 is draft; PRs #64–#70 remain open for review. PR #67, #68, #69 and #70 have their production migrations/workflows applied as described above; do not merge branches without reconciling their current bases and CI.
- **2026-12-01 app review:** Mission Control and Lab AppDeploy apps are deployed; primary Mission Control source embeds Lab. No new hosting or paid service was created.
- **2026-12-01 centralization:** this document is the single index for the LUNA project, current blockers, guardrails, component links and acceptance criteria.

**Current release label:** `OBSERVE_READY` for the latest verified v1.5 intraday session; `PAPER_READY=false`; `LIVE_EXECUTION_ALLOWED=false`. Next update must include timestamped evidence, not an unverified “fixed/ready” label.
