# LUNA Financial Profile Research v1 — 2026-12-08

## Objective
Test whether a point-in-time financial profile improves LUNA's Thai SET/mai paper-only strategy. This is a research branch and does not change the active signal, runtime, order planner, or paper/live gates.

## Research basis
The candidate uses publicly described fundamental factor families rather than any proprietary formula:
- Piotroski F-Score: profitability, leverage/liquidity, and operating efficiency.
- Fama–French profitability and conservative-investment factors.
- Gross profitability / quality.
- Value and momentum combination.
- LUNA's existing price momentum, short-term reversal, volatility and liquidity features.

Academic and official references:
- Piotroski international evidence: https://link.springer.com/article/10.1057/s41260-020-00157-2
- Fama–French profitability/investment: https://www.sciencedirect.com/science/article/pii/S0304405X06001164
- SET Company Fundamental Data: https://www.set.or.th/app/online-data/fundamental-data
- SET Financial Statement service: https://www.set.or.th/app/online-data/financial-statement

## Candidate Financial Profile score
The full candidate is sector-relative percentile ranking (0–1), with lower-is-better features reverse-ranked:
- Quality (25%): ROIC, ROE, ROA, gross margin, net margin, CFO margin.
- Safety (30%): FCF yield, interest coverage, current ratio; lower debt/equity and net-debt/EBITDA.
- Value (20%): earnings yield, FCF yield, lower P/B.
- Growth (25%): EPS growth, revenue growth, net-income growth.

The profile score is a weighted mean of available domain scores, with domain-weight re-normalization only when at least 3 domains are present. Require at least 65% feature coverage and at least 50% coverage in each used domain. Groups smaller than 8 securities are not scored; no market-wide fallback is allowed because it would mix sector accounting regimes.

## Formula candidates
1. FP_FILTER_M1: Financial Profile percentile >= 65th percentile; then use the existing LUNA M1 entry/exit logic unchanged.
2. FP_MOM_REV: 55% Financial Profile rank + 30% 120-session momentum rank + 15% short-term reversal rank (reverse MOM_20).
3. FP_DEFENSIVE: 65% Financial Profile rank + 20% 120-session momentum rank + 15% low-volatility rank.

These are hypotheses, not promoted or validated strategies. Keep the current LUNA baseline as the control.

## Data integrity / PIT
- Use available_at <= decision_ts; never use asOfDate, fiscal period, or retrieval time as availability.
- Prefer SET Last Update Date/04:00 BKK availability helper or source publication timestamp; trade no earlier than the next eligible trading session.
- Preserve restatements as separate versions; only the version available at the historical decision date is eligible.
- Use historical security master, symbol changes, corporate actions, delisted securities, and universe membership as of each date.
- Price and fundamentals must be joined by symbol and timestamp using backward as-of logic.
- No current financial profile may be backfilled across historical dates.

## Preliminary empirical test completed
A five-week exploratory PIT event study has now been run using LUNA's extracted disclosure-screening records and daily price dataset. The available financial measures are narrower than the full profile, so the test used a Quality/Growth/Safety proxy and omitted Value. It compared Financial Profile-only, Financial Profile plus momentum/reversal, Financial Profile plus defensive momentum/volatility, a Technical-only benchmark proxy, and an equal-weight eligible-universe baseline.

The results and limitations are documented in:
- `research-results/luna-financial-profile-pit-event-study-v1.md`
- `scripts/research/luna_financial_profile_event_backtest_v1.sql`

The preliminary result did not justify promoting any candidate: all strategies were negative after the tested cost assumptions, and the Financial Profile variants underperformed the equal-weight eligible universe. The study has only five weekly observations and is not an OOS/frozen-holdout validation. Source screening rows still carry REVIEW_REQUIRED status even where mechanical completeness filters pass.

## Test sequence / promotion gates
1. Data-contract tests: no future available_at, revision selection, duplicate symbol-period, and missing/invalid financials.
2. Cross-sectional factor tests: sector rank direction, missingness, coverage threshold, small-group rejection, deterministic output.
3. TRAIN/DEV formula tournament only.
4. Walk-forward OOS and frozen HOLDOUT remain untouched; no parameter tuning on either.
5. Compare baseline, profile filter, profile+momentum/reversal and profile+defensive variants using identical universe, rebalance dates, execution assumptions, and costs.
6. Report gross/net return, geometric monthly return, max drawdown, Sharpe/Sortino, hit rate, turnover, capacity/liquidity, IC/ICIR, quintile spread, cost stress 0/20/45/60 bps one-way, and benchmark-relative return.
7. Promotion requires positive OOS and frozen holdout after realistic costs, stable K/sector/universe perturbations, fresh-seed replication, adequate coverage, and no leakage. The existing 7% geometric monthly hurdle is a research target only, not a guarantee or a reason to relax gates.

## Current execution status
- Research branch: `research/financial-profile-v1-20261208`.
- Research-only factor scorer, five unit-test cases, CI workflow, reproducible read-only event-study SQL, and preliminary result report have been added.
- The GitHub Actions run could not be verified through the current connector, so code CI is not reported as passed.
- Current research price data stops at 2026-12-03. Full historic PIT fundamentals remain unavailable; the current disclosure-screening history only supports a short event study.
- No SET API credential was available in this run; no new ingestion was triggered.
- LUNA Active strategy and Paper/Live order gates were left unchanged.
