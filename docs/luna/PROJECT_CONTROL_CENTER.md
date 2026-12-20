# LUNA — Single Project Control Center

# Verified production follow-up — 21 December 2026 (Bangkok)

> Latest read-only Production snapshot: 00:05 ICT / 17:05 UTC on 21 December 2026. This section supersedes the 18 December snapshot for mutable runtime, registry, storage and open-PR state. No market-hours Tick/Book evidence was available because this check was after the SET session.

## Current fail-closed state

- All three paper runtimes remain `PAUSED` and `paper_only=true`; paper-cycle cron job 36 remains inactive. Global execution controls remain `execution_mode='paper'`, `armed=false`, `kill_switch=false`.
- v1.5 Registry is now aligned to its actual Research / Not Approved status: `enabled_for_research=true`, `enabled_for_paper=false`, `enabled_for_customer=false`, and `evidence_ref.paper_enabled=false`, `evidence_ref.orders_allowed=false`. The binding remains enabled for its OBSERVE definition but `orders_allowed=false`, `paper_orders_allowed=false`, and `live_execution_allowed=false`.
- The live `public.luna_market_ticks` table is empty after-hours because the intentional retention function deletes ticks older than 35 minutes every 5 minutes (Cron job 11). This is not, by itself, historical data loss. The retained ingest-batch audit shows 15,709 accepted `TOPTRADER_REALTIME` batches / 1,109,220 ticks, with the latest accepted feed at 11 Dec 16:29 ICT and no accepted batches in the prior 24 hours. The operational feed stopped producing accepted batches after 11 Dec; the 35-minute retention is functioning as configured.
- The REST request audit records 480 Full and 481 Priority ingest requests from 14–18 Dec, with 480 and 480 HTTP 200 responses respectively and one Priority request still without an HTTP status. HTTP 200 is only transport-level success, not proof of an accepted market batch. Response excerpts are intentionally cleared after one day once reconciled by `luna_storage_maintenance_prune_v1`; status and response timestamps remain for bounded diagnostics. The older 14–18 Dec response bodies are therefore no longer available for per-request reason analysis. Re-test the live path during an open SET session and verify a new accepted batch.
- A read-only call to `luna_get_15m_shadow_readiness` returned `paper_ready=false`, `promotion_status='BLOCKED'`, `registry_enabled_for_paper=false`, and these blockers: `STALE_OR_MISSING_ENGINE_SNAPSHOT`, `STALE_OR_FUTURE_TOPTRADER_FEED`, `NO_OPEN_SESSION`, `ENGINE_NOT_RUN`, `INSUFFICIENT_15M_HISTORY`, `QUALITY_GATE_50_BAR_HISTORY_NOT_READY`, `NO_VERIFIED_EXECUTION_BOOK`. This is the expected truthful state, not a failure of the read-only function.
- TopTrader REST cache still has 927 `OBSERVATION_ONLY` rows, zero received in the prior 15 or 60 minutes at the check, and zero execution-eligible rows. The latest 15m bar remains 11 Dec 16:30 ICT; no new Shadow decisions exist.
- Storage Guardian at 00:00 ICT reports 475,630,739 bytes / 453.60 MiB, approximately 3.60 MiB above the 450 MiB research stop, zero growth over its prior 30-minute interval, and `RESEARCH_PAUSED`. Raw Prices, core paper tables and archive objects were not changed. Keep Research Writes paused.
- M1 Volume Module remains intentionally disabled since 2 Dec because its latest bars were stale and its quality thresholds were not met. Do not re-enable it while storage is paused.

## Archive integrity correction

The online Source Tables for monthly factor/rank data contain January–May 2026 rows, with row counts matching their v1 manifests. The canonical Production signature function confirms the Factor and Rank Source MD5s match the manifests for February–May 2026, while **January 2026 alone remains mismatched** for both Factors and Ranks. Older months October 2021–December 2025 have already been pruned from Source Tables, so their current source hashes cannot be recomputed from the online tables. No rows should be pruned or overwritten. PR #82 v3 remains a draft candidate to establish exact PostgreSQL NDJSON payload and Storage readback verification before any future deletion.

## Current remediation PRs

- **PR #85** fixes the browser CI defects: scrollable Gate Lists now have named keyboard-focusable regions, and Mobile Safari workspace navigation uses deterministic scrolling offset by the sticky header. Full CI is pending; do not merge before every required check passes.
- **PR #84** updates this Control Center. Its earlier LUNA 2.0 browser test failed on the same two defects addressed by PR #85. Keep it open and re-check its CI after #85 is merged.
- PR #79 remains draft and has an LUNA 2.0 browser compatibility failure on its current head; wait for the accessibility/navigation fix and a clean rerun before considering it.
- PR #80, #82 and #83 remain draft. #83's synthetic one-row PIT contract test passes, but it is not production PIT validation. #82's local archive v3 worker QA passes, but it has not proven Production object readback for the January 2026 v1 source-hash exception.

## Additional Security Advisor verification — 21 December

A full SQL-side review of the currently flagged RLS policies returned 44 policy rows across `cron`, `private` and `public`. Effective privilege checks found zero affected tables with anonymous SELECT, INSERT, UPDATE or DELETE; zero affected tables with authenticated SELECT; and no `USAGE` on the Cron schema for `anon` or `authenticated`. Three public-read policies exist on research snapshot/ranked views and the research-price table, but the corresponding roles have no table SELECT grant in the current database privilege state, so those policies alone do not expose the rows through the Data API. Keep the existing fail-closed policies. The separate Supabase Auth warning for leaked-password protection disabled remains unresolved and requires Auth configuration review.

**Release decision remains OBSERVE / BLOCKED FOR PAPER ORDERS.** No runtime, execution permission, Research Storage Guard or archive deletion control has been opened.

---


# Verified production update — 18 December 2026 (Bangkok)

> This dated audit supersedes the 8 December operational snapshot below wherever the two differ. The 8 December section remains historical evidence; do not read it as the current system state. Latest database observations in this update were read at approximately 23:35–23:38 ICT on 18 December 2026.

## Executive state

**Release state: OBSERVE / BLOCKED FOR PAPER ORDERS.** The LUNA project is not ready for automated paper trading. All three paper runtimes remain `PAUSED` and `paper_only=true`; the v1.5 paper-cycle cron (job 36) remains inactive. No live broker execution is enabled. A successful cron invocation, an open session, an observation quote, or a research candidate does not constitute a verified feed, order, fill, or P&L.

## Latest evidence

| Area | Verified state on 18 Dec | Interpretation |
|---|---|---|
| TopTrader REST cache | 927 symbols; all `TOPTRADER_PUBLIC_REST`, `OBSERVATION_ONLY`, `execution_eligible=false`; 0 rows received in the prior 15 or 60 minutes at 23:35 ICT | Useful for observation only; not an execution book |
| Shadow 15m bars | Latest completed bar: 11 Dec 16:30 ICT; 409 symbols; no completed bars in the last 24 hours | Shadow history is stale by seven calendar days |
| Latest v1.5 engine snapshot | 11 Dec 16:30 ICT: 409 verified bars, 258 symbols with 50-bar history, 22 BUY and 66 SELL candidates | Historical observer evidence only; not current signals or orders |
| Shadow decisions | No decisions newer than the 11 Dec snapshot | Current candidates are unavailable |
| WebSocket probe | 18 Dec 23:27 ICT, diagnostic-only: connected and sent subscription; 1 non-symbol frame, 0 Tick frames, 0 Book frames, 0 parse errors; no DB writes or orders | After-hours probe cannot validate an in-session market feed; repeat during market hours |
| M1 volume ingest | Latest ingest run 2 Dec 14:06 ICT: PARTIAL, 17/20 symbols, 2,707 bars upserted, 3 TopTrader HTTP 502 errors; latest run table has no newer rows. Module control was intentionally set `enabled=false` on 2 Dec because latest M1 bars were 28 Oct, there were no current-date bars, and the profile gate requires >=200 bars/session plus >=15/20 sessions for Composite. The trigger returns NULL when the module is disabled or Storage Guardian blocks research writes. | Cron job 32 is scheduled and invoked, but the M1 module is deliberately paused; do not reactivate until fresh data, profile-quality criteria, and storage headroom are all verified. |
| Daily research prices | Research writes remain disabled by Storage Guardian | Job 27 may report SQL invocation success while doing no actual ingest; do not treat it as a completed refresh |
| Paper v1.5 | THB 30,000 virtual cash, no positions, two cancelled historical orders, zero fills; runtime paused | No v1.5 execution evidence |
| Legacy v1.4 | 42 and 35 historical positions remain isolated by experiment; quantities reconcile to the latest ledger `position_qty_after`; no mismatch | Preserve legacy history; do not reset or merge into v1.5 |
| Daily P&L | Recent daily summaries show `NO_TRADES` and zero fills | No recent realized trading activity |
| Storage | Latest guardian checkpoint 475,581,587 bytes / 453.55 MiB, about 3.55 MiB above the 450 MiB research stop; research writes paused; no delete performed; Raw Prices and core paper tables untouched | Maintain the write guard; do not perform speculative pruning or table rewrites |
| Chart annotations | `luna_chart_annotation_sets` contains 0 rows | Drawing tools are not yet adopted in the live UI |

## Production changes completed on 18 December

1. **REST Priority Polling fix deployed.** Supabase Edge Function `luna-toptrader-market-ingest` is now v23, deployed from merged PR #81 commit `c132f77ded2d610cbec0e8f979b6d6db48694b513`. The faulty priority-minute skip was removed. The full-sweep minute guard is retained. REST observations remain explicitly ineligible for execution, and the existing 30-second Book freshness check remains unchanged. The fix is source-verified and deployed; a successful in-market end-to-end coverage test is still pending because this audit took place after market hours.
2. **Intraday session fast path applied.** The session-opening function now reads an existing OPEN session before taking an advisory lock, and still locks/rechecks before creating or reopening a session. The partial unique index and service-role-only execute permissions remain. Production migration history records this as `luna_intraday_session_open_fast_path` (version `20261218162556`).
3. **Authoritative v1.5 quality gate merged.** PR #67 merged as `a8a0ddd413b660700df3b9ada5d03a0e88a203c4`; four CI workflows passed before merge. This does not grant paper order permission.
4. **Single project Control Center merged.** PR #65 merged as `06beb72c592f8ff3709c993f997df0be0938dfcd`.
5. **Stale metadata corrected.** The v1.5 Registry evidence now reports `orders_allowed=false`, matching the binding configuration. Registry research eligibility and the paper pilot label were preserved; the actual binding still has `orders_allowed=false` and `paper_orders_allowed=false`.
6. **Superseded PRs closed with audit comments.** PR #71 was closed because its v1.5 migration chain is already represented in current master/production and two older branch variants are inferior to current master. PR #72 was closed because current master matches deployed M1 archive Edge Function v6 and contains its archive migrations/guards. Neither PR was force-merged.

## Paper authority and portfolio invariants

- All three runtime records remain `PAUSED` and `paper_only=true`.
- Job 36 (`luna-paper-v15-pilot-cycle`) remains inactive.
- The v1.5 strategy binding remains `enabled=true` as a binding record, but `orders_allowed=false`, `paper_orders_allowed=false`, and `live_execution_allowed=false`.
- Global controls remain `execution_mode='paper'`, `armed=false`, `kill_switch=false`.
- The paper cycle function requires an explicitly RUNNING paper runtime, the Registry permission, binding permissions, and safe global controls before it can proceed. The runtime state and binding permissions currently block it.
- The v1.5 Registry remains in `RESEARCH`; latest research evidence remains `NOT_APPROVED`. No promotion or profitability claim is permitted.
- The v1.4 position quantities reconcile with the latest per-symbol ledger state. A previously suspected cash mismatch was a query-order artifact: multiple fills shared timestamps; the correct fill row's `cash_after` matched runtime cash. No balance repair is required.
- Never modify Raw Prices, historical Orders/Fills/Ledger/Positions, or Portfolio balances to make the dashboard look current.

## Archive and data retention

- M1 archive: 4 v1 manifests and 7 v2 manifests are VERIFIED (v2: 90,167 rows). The source M1 bars table is empty after the prior archive operation. The public legacy v1 prune RPC is fail-closed; v2 pruning requires fresh storage-object readback receipts and exact source row/hash equality. Do not restore/prune until a specific business need and backup check exist.
- Monthly factor archive v1: 56 VERIFIED manifests covering October 2021–May 2026, approximately 48,031 factor rows and 47,984 rank rows. A 21 Dec check through the canonical Production signature function found Factor and Rank MD5s match for February–May 2026; January 2026 alone remains mismatched despite matching row counts. Sources for October 2021–December 2025 have already been pruned and cannot be rehashed from online tables. January remains online and must not be pruned until its payload and object-readback integrity is reconciled.
- PR #82 remains draft for a PostgreSQL-native NDJSON v3 archive verification path; production object readback and January reconciliation are still required.
- Storage Guardian remains `RESEARCH_PAUSED`. Research writes stay disabled until headroom is safely below threshold and a verified retention/backup plan is approved. No `VACUUM FULL`, bulk indicator tournament, research prune, or quota override.

## Security review

- Supabase still reports 35 anonymous-access-policy warnings and one warning for disabled leaked-password protection.
- Sampled `anon` and `authenticated` access paths to internal data were checked: private tables do not grant client SELECT; key session, quality-gate, scheduler, paper-cycle, and verified-ingest RPCs are not executable by `anon` or `authenticated`; service-role-only grants remain. The Cron schema is not exposed to client roles through schema USAGE.
- The warning count is not proof of exposure, but this review covered representative paths, not all 35 resources. Do not blanket-delete RLS policies. Leaked-password protection remains a manual Auth configuration item and was not changed in this audit.

## Remaining open work

| Priority | Workstream | Next required evidence |
|---|---|---|
| P0 | Verified TopTrader live Book | During an open SET session, capture raw Tick/Book frame timestamps and compare to provider UTC event-time contract. Do not substitute REST `generatedAt` for Book event `datetime`. Do not relax freshness or future-time rejection. |
| P0 | 15m observer recovery | After verified Book ingestion returns, prove fresh 15m bars, at least 50 verified bars per symbol, a current Quality Gate snapshot, and no stale/no-action regression. |
| P1 | M1 volume | Diagnose why the latest persisted ingest run is 2 Dec and why 3/20 requests returned HTTP 502; reconcile active Cron with actual worker progress before changing schedule. |
| P1 | Research Storage | Keep research writes paused; repair headroom only through verified backup/retention work. |
| P1 | Financial Profile / PIT | PR #83 remains draft; synthetic one-row normalizer test is not production PIT evidence. Require multi-company fixtures, source lineage, point-in-time date assertions, and controlled production import. |
| P1 | Chart drawing tools | PR #79 remains draft; validate chart rendering and annotation persistence in the actual UI before merge/deploy. The annotation table currently has no user drawings. |
| P1 | WebSocket coverage | PR #80 remains draft; repeat the coverage A/B test during an open session, not after hours. |
| P1 | Monthly archive v3 | PR #82 remains draft; resolve January checksum mismatch and test production object readback before any prune. |
| P2 | Auth leaked-password protection | Enable through Supabase Auth security configuration after owner review; no compatible in-chat setting write was available in this audit. |

## Current PR register (21 December)

| PR | State | Current interpretation |
|---|---|---|
| #81 | Merged | REST Priority Polling fix; deployed as Edge v23 |
| #67 | Merged | Authoritative v1.5 Quality Gate |
| #65 | Merged | Canonical Control Center |
| #71 | Closed | Superseded by current master/production migrations |
| #72 | Closed | Superseded by current master/deployed M1 archive v6 |
| #79 | Draft / open | Chart drawing tools; UI validation outstanding |
| #80 | Draft / open | WebSocket coverage audit; live-session A/B test outstanding |
| #82 | Draft / open | Monthly factor archive v3; January integrity mismatch outstanding |
| #83 | Draft / open | SET PIT normalization; synthetic test only |

**Release decision:** keep LUNA in OBSERVE. Keep all paper runtimes PAUSED, job 36 inactive, binding order permissions false, and live execution locked until the P0 verified-feed and observer evidence is complete and separately reviewed.

---


**As-of:** 2026-12-08 — latest production audit (Asia/Bangkok)  
**Project:** LUNA SET/mai 15-minute automated paper-trading system  
**Canonical strategy under test:** `luna-th1h-v1.5.0-qualitygate-research`  
**Pilot capital:** THB 30,000 (simulated only)  
**Operating mode:** PAPER ONLY — live broker execution must remain locked  
**Cost constraint:** No paid plan, paid feed, paid archive, paid hosting, or other new charge.

> This file is the single project index and operating record for LUNA. New LUNA work should update this control center and link the relevant code, migration, PR, test evidence, or blocker here. Keep components modular, but do not create another competing “main LUNA” project or duplicate backlog.

## 1. Current operational status — 8 December 2026

**Current release label: OBSERVE_RUNNING. PAPER_READY=false. LIVE_EXECUTION_ALLOWED=false.** The current 15-minute data path is operating, but the v1.5 paper runtime remains paused and its experiment is OBSERVE-only. Candidate decisions are not orders, orders are not fills, and a successful pg_cron invocation is not proof that a research ingest completed.

**Latest live snapshot verified against Supabase on 8 December 2026 (Bangkok time):**

| Area | Current evidence | Status / interpretation |
|---|---|---|
| Supabase project | LUNA-TH1H, ACTIVE_HEALTHY, ap-southeast-1 | Database is reachable |
| TopTrader ingest | 447 accepted TOPTRADER_REALTIME batches, 32,380 ticks; latest batch 16:29 BKK; max 100 symbols in a batch | Intraday feed is active |
| Verified 15m bars | 6,260 verified bars, 842 symbols, 18 bar-end timestamps for 8 Dec; latest bar 16:30 BKK | Current session data is present; this is not full 930-symbol coverage |
| Latest v1.5 decisions | At 16:30 BKK: 30 BUY_CANDIDATE and 33 SELL_CANDIDATE rows; all 63 have verified book/feed flags | Observe-only candidates; not orders or fills |
| Daily research prices | 1,082,584 rows, 927 symbols; latest date 3 Dec 2026 with 589 symbols | Stale relative to the 8 Dec session; do not describe the full research dataset as current |
| Daily refresh cron | Job 27 is active; invocations on 8 Dec returned SQL status succeeded / “1 row” through 17:20 BKK | The function returned NULL before dispatch because the Storage Guardian blocks research writes; no Edge Function ingest request was posted |
| Research worker | 589 symbols PROCESSED, 336 QUEUED (43 tagged WAITING_FOR_STORAGE_CAPACITY), 6 SKIPPED; heartbeat last seen 1 Dec 09:50 BKK. Worker-tick cron is inactive | Research queue/worker is not progressing after 1 Dec |
| Storage | Direct database size read: 474,557,587 bytes / 452.57 MiB. Research stop: 471,859,200 bytes / 450 MiB. Guardian checkpoint at 8 Dec 17:00 BKK recorded 480,177,299 bytes and RESEARCH_PAUSED | Both readings are above the research stop; research writes must remain paused. The two size snapshots differ, but neither authorizes new research writes |
| Storage guard | research_writes_allowed=false; paper_operational_writes_allowed=true; dry_run=true; delete_performed=false; raw_prices_touched=false; core_paper_tables_touched=false | No destructive cleanup was performed by the guardian; do not bypass it |
| v1.5 OBSERVE experiment | LUNA-15M-QUALITYGATE-V15, mode OBSERVE, status RUNNING, orders_allowed=false, signal_table_writes_allowed=false, minimum 50 verified bars, live_allowed=false | Observe-only protocol remains authoritative |
| v1.5 paper runtime | LUNA-PAPER-LIVE-15M-V15-PILOT, PAUSED, paper_only=true, initial capital/cash THB 30,000, reserved cash 0, realized P&L 0, fees 0; last heartbeat 1 Dec 14:45 BKK | No active v1.5 paper cycle |
| v1.5 orders / fills / ledger | Two historical v1.5 orders, both CANCELLED; zero v1.5 fills and zero v1.5 ledger rows. Overall paper ledger has 606 legacy rows, latest 30 Oct 2026 | No v1.5 execution proof; legacy v1.4 history stays isolated |
| Scheduler | TopTrader market/priority/WebSocket ingest and 15m shadow scheduler are active. Paper-v1.5 cycle job 36, research worker job 28, and dataset-integrity audit job 29 are inactive. Legacy control-plane precompute job 7 remains active | Maintain separate status for market observation, research, and paper execution |
| Strategy registry | v1.5 lifecycle is RESEARCH and enabled_for_paper=true, while its current live experiment is OBSERVE with orders_allowed=false | Configuration mismatch to review; registry flag alone does not grant execution authority |
| Security lint | Supabase reports 35 anonymous-access policy warnings and leaked-password protection disabled | Review affected access paths deliberately; do not blanket-change policies |

### Current interpretation

- The intraday data path is active and the v1.5 observer is producing verified candidate rows. The latest 16:30 BKK bar contained 30 BUY_CANDIDATE and 33 SELL_CANDIDATE decisions. Those rows are not paper orders; do not infer an order, fill, position, or P&L from them.
- The v1.5 experiment protocol explicitly remains OBSERVE-only. The runtime is PAUSED. The two v1.5 orders from 18 Nov remain cancelled, and no v1.5 ledger row or fill has been produced. Keep order authority false.
- The daily research dataset is behind the live market session by five calendar days. The cron's SQL status is a no-op: luna_trigger_daily_research_ingest returns NULL before net.http_post when the Storage Guardian denies research writes. The Edge Function is therefore not dispatched. Do not treat cron success as a successful ingest.
- The Research Worker heartbeat stopped on 1 Dec. Its queue history is not evidence of continued processing. The worker cron and daily integrity-audit cron are disabled.
- The database is above the 450 MiB research-stop threshold. Research writes are paused. Do not run another bulk Indicator Tournament, formula search, retention prune, table rewrite, VACUUM FULL, or quota override.
- One strategy registry field says enabled_for_paper=true while the actual v1.5 experiment remains OBSERVE and explicitly forbids orders. The exact experiment-authority database guard still applies; investigate this mismatch before any future Paper activation.
- Keep v1.4 historical orders, fills, ledger, positions and runtime separate from v1.5. Do not reset, merge, or rewrite the legacy account to make the v1.5 dashboard look active.

### Research evidence added on 8 December

This is preliminary research evidence, not a strategy promotion decision:

1. **Daily indicators:** the read-only comparison used the available daily history from 14 Oct 2021 to 3 Dec 2026 with chronological Train/Validation splits and a 40 bps cost assumption. SMA 20/50 cross, RSI14 cross/recovery, and Bollinger lower-band reclaim all had negative mean net returns across the tested SET/mai validation horizons. The closest result was Bollinger reclaim in mai over five sessions at about -0.0176% net, with only 39.38% win rate after costs. It did not pass.
2. **15-minute indicators:** a short four-session screen (1–4 Dec) compared Stochastic, SMA, MACD, Bollinger, Donchian and the LUNA v1.5 quality gate using verified TopTrader bars. Every tested rule remained negative after the 40 bps cost assumption. The least-negative mean was the v1.5 quality gate at a 16-bar horizon (-0.1502%), based on only 50 observations across 38 symbols and three sessions. It is not sufficient evidence for promotion.
3. **Donchian correction:** an initial query counted repeated days above the same 20-bar breakout as separate events. The corrected first-breakout test removed that signal duplication; the apparent mai outperformance was not robust and was heavily affected by extreme low-liquidity outliers.
4. **Limitations:** this was signal-return screening, not a full THB 30,000 portfolio replay with simultaneous positions, lot sizing, liquidity/market-impact constraints and reconciled fills. The holdout was not used for model selection and has not been opened for final evaluation. Daily price data is stale after 3 Dec, and PIT/survivorship/corporate-action checks remain required.

### Single priority board

| Priority | Workstream | Current next action | Owner / evidence |
|---|---|---|---|
| P0 | Project source of truth | Merge this documentation-only control-center PR after the current audit is written back; keep one canonical project index | PR #65 |
| P0 | Research storage | Keep research writes paused; investigate safe, verified storage headroom without deleting Raw Prices or paper records | Storage Guardian; 450 MiB stop |
| P0 | Daily research freshness | Diagnose why daily price date remains 3 Dec although cron job 27 returns “1 row”; inspect business payload, source gaps and ingest symbols | Daily ingest / job 27 |
| P0 | Source-control drift | Reconcile production-applied v1.5 migrations with repository history; review clean source and regression coverage before merging | PR #71; related PR #67 |
| P0 | Paper authority consistency | Resolve registry enabled_for_paper=true versus OBSERVE experiment orders_allowed=false; preserve the DB experiment-authority guard | PR #66 merged; registry/experiment review pending |
| P1 | Paper execution proof | Keep runtime paused until a separately reviewed PAPER experiment exists and the natural verified next-bar → order → fill → ledger → cash/position/P&L chain is proven | PR #71, DB experiment protocol |
| P1 | Shared portfolio access | Finish authentication / owner-admin authorization and fail-closed tenant boundary review | Draft PR #78 |
| P1 | M1 archive safety | Review immutable manifest, content-addressed object and safe restore/prune checks; prefer the later hardening PR | PR #72 supersedes earlier PR #68 |
| P1 | Control Room UI | Keep dashboard candidate/order/fill distinctions and live backend blockers; do not change production alias until live-session proof | PR #64 |
| P1 | Autonomous research / PIT | Keep as draft until worker recovery, storage headroom, PIT checks and restore evidence are all verified | Draft PR #63 |
| P2 | Indicator tournament | Resume only after storage is safe and daily PIT data is fresh; record all attempts, negative results, costs, holdout lock and reproducible methodology | Read-only research findings above |

### Open / merged change register

| Change | Status at 8 Dec | Role in the single project |
|---|---|---|
| PR #65 — single project control center | Open; docs-only; clean/mergeable before this update | This canonical document and root README entry point |
| PR #71 — restore v1.5 migration chain and close observer findings | Open | Current source-control recovery and observer review fixes; inspect before merge |
| PR #72 — immutable M1 archive and restore | Open | Later safety hardening; supersedes the earlier M1 archive implementation |
| PR #78 — shared portfolio API authentication | Draft / open | Private API access control; do not expose account or portfolio data publicly |
| PR #67 — authoritative v1.5 quality gate | Open | Earlier quality-gate implementation; review together with PR #71 |
| PR #68 — private verified M1 archive | Open | Earlier archive implementation; review together with PR #72 |
| PR #64 — v1.5 Control Room UI | Open | UI branch / protected preview; production alias unchanged |
| PR #63 — autonomous research, PIT integrity and resilient worker | Draft / open | Research worker/PIT/archive proposal; currently storage-blocked |
| PR #62 — public market stream and MCP release controls | Draft / open | Reliability and release controls; live execution remains disabled |
| PR #66 — explicit paper experiment authority guard | Merged | DB guard requires exact RUNNING PAPER experiment with explicit order permission |
| PR #69 — exclude delisted AKS from active universe | Merged | Universe correction; historical price evidence preserved |
| PR #70 — align v1.5 readiness with authoritative engine payload | Merged | Readiness contract fix; OBSERVE_READY does not grant PAPER authority |

### How future LUNA work is consolidated

- This file is the only project-level status, architecture index, priority list and cross-workstream backlog.
- Keep source code, migrations, tests and research evidence in their existing component folders; link them here rather than copying them into a second control center.
- Treat docs/LUNA_PAPER_TRADING_CONTROL_ROOM.md as a UI/implementation contract, docs/luna-theory-engine-v1.md as a research-method reference, and research-results/ as evidence artifacts — none of these is a second operational status source.
- Each new chat/task must start from this control center, confirm current Supabase state, update only the relevant section, and record the verification and exact blocker here.
- Do not create another “master LUNA” issue, backlog, dashboard or status file.

### Immediate next work order

1. Merge this documentation-only control center and direct the repository root README to it.
2. Review PR #71 against the production migration ledger and its tests; do not bypass observer-only and experiment-authority gates.
3. Trace daily ingest job 27 from cron invocation through business payload to row-level dataset/date coverage. Do not call a one-row cron result a successful refresh.
4. Keep research writes paused until a fresh guardian check is below the 450 MiB stop with safe headroom; do not create new paid resources.
5. Reconcile the v1.5 registry/experiment permission mismatch by reviewed code/config change, not by directly arming the paper runtime.
6. Keep the v1.5 runtime paused and paper order cycle disabled until the separate PAPER experiment and full execution evidence are approved.

> Sections 2–8 below retain the detailed architecture, root-cause notes, acceptance gates, guardrails and historical audit trail. Where a number or status differs from this 8 Dec snapshot, this section is authoritative. Refresh the current snapshot before future work.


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
| Explicit paper-experiment order-authority guard | [PR #66 — Paper experiment authority](https://github.com/sakdiphongkan-ops/ceos-platform/pull/66) — merged 3 Dec |

**Legacy-document warning:** `luna-th1h/README.md` still describes a Railway worker → Supabase → Vercel architecture and THB 1,000,000 initial capital. Those statements are not the current v1.5 pilot configuration. The current pilot uses THB 30,000 simulated capital and observed Supabase-native cron/Edge Function ingestion. Treat the old README as historical until it is reconciled in a reviewed change. The connected Railway account currently exposes no projects; do not create or subscribe to a new Railway service to solve this.

## 3. Root-cause register

### P0 — Research storage governor is holding the research pipeline

- Latest direct read on 8 Dec: **474,557,587 bytes (452.57 MiB)**. The Free-tier policy research stop is **471,859,200 bytes (450 MiB)**, so the direct reading is already above the research stop.
- The Storage Guardian checkpoint at 8 Dec 17:00 BKK separately recorded 480,177,299 bytes and state RESEARCH_PAUSED. It reports research_writes_allowed=false, paper_operational_writes_allowed=true, dry_run=true, delete_performed=false, raw_prices_touched=false and core_paper_tables_touched=false. The direct database-size read and the checkpoint differ; both are above the research stop.
- Current policy: LUNA_STORAGE_GUARDIAN_V1_20261130, plan tier free. The 450 MiB threshold is a stop line, not a target.
- The retained public.luna_research_prices table is about 258.63 MiB in the guardian snapshot and contains 1,082,584 rows. It is source evidence and must not be deleted, rewritten, or used as a storage shortcut.
- Research writes must remain paused until a fresh guardian measurement is below the stop threshold with safe headroom. Do not run a bulk tournament, formula search, DELETE, TRUNCATE, VACUUM FULL, table rewrite, quota override, or paid upgrade.

**Completed no-cost retention work:** verified private M1 volume archives and monthly factor/rank archives are described in the historical audit below. Preserve manifests, content hashes, readback evidence and the January 2026 archive exception. Never prune from row counts alone.

**Latest safe-action check:** the guardian has not performed a deletion and reports that Raw Prices and core paper tables were not touched. Continue read-only diagnostics and only use narrowly scoped operational writes that the guardian explicitly allows.

### P0 — Daily research dataset is stale and mostly incomplete

The persisted dataset currently ends on **2026-12-03**, with 1,082,584 rows across 927 symbols and 589 symbols present on the last date. The 8 Dec refresh cron did not dispatch its Edge Function: the SQL function luna_trigger_daily_research_ingest(p_limit,p_requeue_stale,p_period1) checks private.luna_storage_status_v1()->>'research_writes_allowed' before reading its scheduler secret or calling net.http_post; when the guard is false it returns NULL immediately. pg_cron still reports the SELECT statement as succeeded / “1 row”, which is only a successful SQL invocation, not an accepted ingest.

The queue for dataset 1af83c59-a56f-461f-b03e-f3d04e67e384 now contains 589 PROCESSED, 336 QUEUED and 6 SKIPPED. Forty-three of the queued rows carry WAITING_FOR_STORAGE_CAPACITY; the remaining queued rows have no error yet and have not started. These rows were last updated on 3 Dec and have no started_at/finished_at timestamp. The Research Worker heartbeat is stale (last seen 1 Dec 09:50 BKK) and worker-tick cron job 28 is inactive. Do not describe the queue as clear.

The latest recorded quality audit remains 29 Nov with status WARN and 986 null OHLC rows, 4,667 inconsistent OHLC rows and 127 short-history symbols. The audit dataset itself ended on 18 Nov. Current table-level checks also detect 1,072 rows with null OHLC and 4,667 inconsistent OHLC observations. Invalid rows must be excluded from calculations, never forward-filled or silently replaced.

**Root cause:** daily ingest is intentionally blocked at the first storage-governor gate; this is not evidence of a TopTrader connection failure or a broken luna-daily-ingest URL. The active cron merely calls a function that returns NULL before dispatch. The Research Worker function contains the same storage guard and would also return BLOCKED_STORAGE_GOVERNOR before claiming/processing jobs.

**Remaining resolution:** keep research writes and worker disabled until storage is safely below the 450 MiB stop with headroom. Then verify the actual request/response and ingest-symbol row updates in a controlled bounded run before enabling a worker schedule. Do not weaken or bypass the storage guard, auto-requeue stale symbols, fill gaps, or lower data-quality gates to manufacture coverage. Preserve skipped symbols and no-history exceptions.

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

The v1.5 runtime LUNA-PAPER-LIVE-15M-V15-PILOT remains **PAUSED**, paper_only=true, with THB 30,000 cash, zero reserved cash, zero realized P&L and zero fees. Its last heartbeat was 1 Dec 14:45 BKK. The matching experiment remains RUNNING in OBSERVE mode, with orders_allowed=false and signal_table_writes_allowed=false.

The two historical v1.5 pilot orders from 18 Nov are both CANCELLED. There are zero v1.5 fills and zero v1.5 rows in luna_paper_trade_ledger. The entire legacy paper ledger has 606 rows, with the latest ledger row on 30 Oct; these rows belong to historical v1.4 work and must not be merged into v1.5.

The 8 Dec 16:30 BKK decision bar contains 30 BUY_CANDIDATE and 33 SELL_CANDIDATE rows, each with verified_book=true and feed_verified=true. This is evidence that the observer produced candidates, not proof of execution. The decisions table also holds 1,208 v1.5 rows across 241 symbols for the current day; these are still not orders or fills.

**Required resolution:** first reconcile the strategy registry / experiment permission mismatch described below. Then, only after a separate reviewed PAPER experiment exists, prove on a real SET/mai session: completed 15m candidate bar → next eligible verified two-sided book → risk-approved paper order → fill with source quote timestamp → fee/slippage → append-only ledger → cash/position update → portfolio/P&L snapshot. Capture trace IDs and timestamps at every transition. Synthetic fixtures are not production proof.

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

**Additional finding from 8 Dec:** the v1.5 row in luna_strategy_registry is still lifecycle_stage=RESEARCH and enabled_for_paper=true, while the exact experiment remains OBSERVE with orders_allowed=false and the runtime remains PAUSED. Treat this as a configuration inconsistency requiring reviewed reconciliation. The exact experiment-authority guard from merged PR #66 remains the last database-side barrier; do not arm the runtime or change order flags to work around this mismatch.

### P0 — The v1.5 OBSERVE readiness contract was misreading the engine payload (fixed)

The v2 engine writes `eligible_symbols_50_verified_bars`, while the readiness API originally read only `eligible_symbols`. This made a real non-zero eligible count appear as zero and returned a false `INSUFFICIENT_15M_HISTORY` blocker. Migration `20261203054051_luna_v15_readiness_engine_payload_contract_v1` now prefers the authoritative v2 field and validates that the matching experiment remains RUNNING/OBSERVE with paper/order/live permissions false.

**Production verification on 2026-12-03 12:40 Bangkok:** `luna_get_15m_shadow_readiness()` returned `OBSERVE_READY`, no blockers, 118 eligible symbols, 123 symbols with at least 50 verified bars in the rolling 10-day window, 330 verified symbols on the latest 12:30 bar, and 18 BUY / 17 SELL candidates. The response explicitly states `paper_ready=false`, `orders_allowed=false`, `live_execution_allowed=false`; no orders were created. The source migration is in [PR #70](https://github.com/sakdiphongkan-ops/ceos-platform/pull/70), whose four CI workflows all passed.

**Current interpretation:** the v1.5 OBSERVE history gate is met for a subset of symbols; the bot is not PAPER_READY. Do not reduce the 50-bar rule or infer paper authority from OBSERVE_READY.

### P1 — The generic monthly self-test is not the v1.5 intraday readiness oracle

`public.luna_system_self_test(strategy,date)` still gates on daily fast cache/state, monthly forecast-stability stages, CEOS rows for the date and `month_closed`. Keep it for the legacy monthly-research path only. The current v1.5 15m readiness API now reads the authoritative engine payload and verifies the OBSERVE experiment contract; it returns `OBSERVE_READY` for the latest session. Do not change `month_closed`, synthesize forecast stages or insert CEOS rows solely to make the generic monthly test green.

The broker adapter being `UNCONFIGURED` is expected while the live broker is locked. Do not configure a broker or add credentials to make a paper-readiness dashboard green; broker configuration is a live-execution concern, not a prerequisite for this OBSERVE-only experiment.

### P1 — Legacy v1.4 positions are not reconciled

The verified v1.4 runtime is PAUSED and contains 42 open positions. At audit, 0/42 had a latest TopTrader two-sided book meeting the 60-second freshness condition. A separate older v1.4 runtime also retains 33 non-zero positions. Do not merge these positions into the v1.5 pilot, mark them from stale prices, or restart either old runtime. Reconcile each legacy experiment independently using its fills and verifiable current marks.

### P1 — UI, source-control and project workstreams are fragmented

- **PR #65** is the documentation-only single project control center. It is being refreshed from the 8 Dec production snapshot and should become the sole project-level status/backlog after merge.
- **PR #64** is the repository-based v1.5 Control Room UI. Its preview is not the production alias; keep it under review until live-session evidence is demonstrated.
- **PR #63** is draft autonomous research/PIT/worker work. Do not enable its research writes while storage is above the 450 MiB stop.
- **PR #71** restores the production-applied v1.5 migration chain and addresses observer review findings. It is the current source-control recovery path; inspect and validate before merge.
- **PR #67** is the earlier authoritative quality-gate implementation. Review it together with PR #71; do not merge overlapping branches without comparing migrations and commits.
- **PR #72** is the later M1 archive immutability/restore hardening. It supersedes the earlier implementation in PR #68 for review purposes.
- **PR #78** is a draft shared Portfolio API authentication change. Private account, portfolio and order data must remain unavailable without owner/admin authentication.
- **PR #62** is draft public market-stream/MCP reliability work; HTTP/Supabase remains the market source of record and no new live execution path is authorized.

Keep Mission Control as the deployed operational surface and Lab as its research module. Do not create a competing dashboard or project backlog.

### P1 — Security warnings need a deliberate review

The Supabase advisor reported 35 anonymous-access policy warnings across cron and LUNA tables, plus leaked-password protection disabled. Review every affected table's intended role and actual API access before changing policies. Do not blanket-disable anonymous policies: first verify Mission Control, Edge Function and service-role access paths, then add regression tests for authorized and unauthorized access. No credentials or secret values belong in this document.

## 4. Duplicate / stale work disposition

| Item | Current disposition |
|---|---|
| LUNA Project Control Center | Sole project-level status, architecture index, priority list and backlog: this file |
| Root README | Links to the control center and deployed Mission Control / Lab surfaces |
| docs/LUNA_PAPER_TRADING_CONTROL_ROOM.md | UI/implementation contract only; points back to this control center |
| docs/luna-theory-engine-v1.md | Research-method reference only; not an operational status source |
| research-results/ | Preserve detailed research output as evidence artifacts; index relevant winners and negative results here |
| LUNA Mission Control AppDeploy app | Keep as the currently deployed dashboard |
| LUNA Lab AppDeploy app | Keep as the research module and compatibility target; do not delete while Mission Control embeds it |
| PR #65 | Merge this documentation-only control center after verifying updated content |
| PR #71 / #67 | Review together for v1.5 migration recovery and quality-gate fixes; preserve production safety contracts |
| PR #72 / #68 | Prefer the later immutable M1 archive safety review; do not prune without exact source verification |
| PR #78 | Keep draft until owner/admin authorization and tenant-boundary tests are complete |
| PR #64 | Keep open for review; no production alias change until live-session proof |
| PR #63 | Keep draft; storage and Research Worker recovery remain blocked |
| PR #62 | Keep draft until release controls and reliability verification are complete |
| PR #66 | Merged; explicit PAPER experiment-authority DB guard |
| PR #69 | Merged; delisted AKS excluded from active universe while history is preserved |
| PR #70 | Merged; v1.5 readiness reads the authoritative engine payload |
| v1.4 runtimes and holdings | Keep paused and isolated; preserve all ledger/position history |
| Old Railway / THB 1,000,000 instructions in luna-th1h README | Historical only; current pilot is THB 30,000 and Supabase-native observation |
| Raw prices and core paper records | Immutable for research cleanup; do not delete, rewrite, reset or merge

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

1. **Consolidate first:** keep this file as the sole project control center. Merge PR #65 after the current production snapshot has been read back and its links are verified.
2. **Protect the storage stop:** keep research writes paused while the database is above 450 MiB. Run only read-only diagnostics or explicitly allowed bounded paper-operational work. Do not delete Raw Prices, M1 source history, orders, fills, ledger, positions, cash or portfolio.
3. **Restore source-to-production parity:** review PR #71 against the actual Supabase migration ledger, code and regression tests. Reconcile it with PR #67 before merging; do not reconstruct production migrations from assumptions.
4. **Fix Daily Research freshness:** diagnose why cron job 27 returns “1 row” but maximum price date remains 3 Dec. Verify the business payload, source coverage and per-symbol row counts. Only resume Research Worker after safe storage headroom and a verified free-tier path.
5. **Reconcile v1.5 permission flags:** investigate registry enabled_for_paper=true versus the OBSERVE experiment's orders_allowed=false and the paused runtime. Keep PR #66's exact experiment-authority database guard intact.
6. **Complete shared API security:** review draft PR #78 and the Supabase anonymous-access warnings. Inspect each access path before changing RLS policies; do not blanket-open or blanket-close policies.
7. **Keep Paper activation gated:** do not enable the v1.5 Paper Cycle until a separately reviewed PAPER experiment exists and the natural order/fill/ledger/cash/position/P&L chain is proven.
8. **Resume Indicator Tournament only when safe:** require fresh daily PIT data, verified point-in-time universe and safe storage. First do reproducible read-only/portable research; do not persist bulk tournament outputs to Supabase while Research writes are paused.

**Cost rule:** no Supabase Pro/compute add-on, paid SET/SETTRADE/TopTrader feed, R2 paid setup, Railway service, new paid monitoring, or paid model/API usage. If the free path cannot meet storage or data requirements, report the exact constraint and stop safely; do not incur a charge automatically.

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


- **2026-12-08 consolidated production audit:** intraday TopTrader ingest accepted 447 batches / 32,380 ticks, and the 15m shadow table held 6,260 verified bars across 842 symbols and 18 bar-end timestamps for the day. The latest 16:30 BKK decisions were 30 BUY_CANDIDATE and 33 SELL_CANDIDATE rows. The v1.5 experiment remains OBSERVE-only; the paper runtime remains PAUSED with THB 30,000 cash and zero v1.5 fills/ledger rows.
- **2026-12-08 research/storage audit:** daily research prices remain at 3 Dec (589 symbols that date); the Research Worker heartbeat and job queue have no activity after 1 Dec. Direct database-size read was 452.57 MiB and the guardian's latest checkpoint showed RESEARCH_PAUSED above the 450 MiB stop. No raw price or core paper table was altered.
- **2026-12-08 initial Indicator comparison:** Daily SMA/RSI/Bollinger validation and the four-session 15m comparison did not produce a robust positive net candidate after 40 bps costs. These are preliminary negative findings, not strategy promotion evidence. Donchian repeated-breakout counting was corrected before the result was documented.
