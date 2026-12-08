# LUNA Financial Profile PIT Event Study v1 — 2026-12-08

## Status
PRELIMINARY RESEARCH ONLY — NOT PROMOTED. No Active signal, paper runtime, order gate, or live execution setting was changed.

## Data used
- Price dataset: `LUNA_RESEARCH_PRICES_DAILY_5Y_COMPACT_20260919`, dataset id `1af83c59-a56f-461f-b03e-f3d04e67e384`.
- Daily prices in Supabase: 1,082,584 rows, 927 symbols, 2021-10-14 through 2026-12-03. The latest price date is five calendar days stale as of this report date.
- Disclosure screenings: 1,718 rows across 846 symbols; filing/disclosure records have no populated `filed_at`, so we did not use `period_end` or `filed_at` as information-availability timestamps.
- Strict first-clean PIT event set: 348 disclosure events across 198 symbols (174 events for 2026-06-30 and 174 for 2026-09-30). Eligibility required extraction status EXTRACTED, confidence >= 0.75, no missing fields, consolidated basis confirmed, no unknown units, and a sector classification.
- For each disclosure event, `available_at` is conservatively the greatest of screening creation time, extraction time, and discovered time. Only records available before the entry date were eligible. The earliest qualifying clean screening per disclosure was retained; the newest period available per symbol was selected for each rebalance date.

## Tested profile proxy
The complete four-pillar profile could not be populated from this data. Value inputs such as earnings yield, P/B and FCF yield, and full ROIC/ROE/CFO quality history were not available as an adequate PIT panel. The event study therefore uses a three-domain proxy:
- Quality: sector-ranked quarterly profit growth and parent net margin.
- Growth: sector-ranked quarterly revenue growth.
- Safety: sector-ranked current ratio, cash/current liabilities, and inverse liabilities/equity.
- Domain weights follow the proposed profile weights after excluding unavailable Value: (25% Quality + 25% Growth + 30% Safety) / 80%.

Tested top-quintile portfolios:
1. `FP_ONLY`: Financial Profile proxy only.
2. `FP_MOM_REV`: 55% profile + 30% 120-session momentum + 15% short-term reversal.
3. `FP_DEFENSIVE`: 65% profile + 20% momentum + 15% low volatility.
4. `TECHNICAL_BASELINE`: 60% momentum + 25% short-term reversal + 15% low volatility, with no fundamental score.
5. `ALL_ELIGIBLE`: equal-weight all eligible scored names.

All factor ranks were calculated within sector. Rebalances were weekly; entry was adjusted daily open and exit was adjusted close after five trading sessions. There are five non-overlapping portfolio windows: 2026-10-26 to 2026-10-30, 2026-11-02 to 2026-11-06, 2026-11-09 to 2026-11-13, 2026-11-16 to 2026-11-20, and 2026-11-23 to 2026-11-27.

## Results
All figures are cumulative compounded returns across five weekly windows, not annualized forecasts. Round-trip cost sensitivity assumes 20, 45 or 60 bps per side (40, 90 or 120 bps per completed buy/sell cycle).

| Strategy | Gross cumulative | Net @20 bps/side | Net @45 bps/side | Net @60 bps/side | Winning weeks |
|---|---:|---:|---:|---:|---:|
| ALL_ELIGIBLE | -4.48% | -6.40% | -8.74% | -10.13% | 1/5 |
| TECHNICAL_BASELINE | -6.04% | -7.93% | -10.24% | -11.61% | 2/5 |
| FP_MOM_REV | -6.46% | -8.34% | -10.65% | -12.02% | 2/5 |
| FP_ONLY | -7.27% | -9.14% | -11.43% | -12.79% | 1/5 |
| FP_DEFENSIVE | -7.80% | -9.66% | -11.94% | -13.29% | 2/5 |

Top-quintile portfolio sizes were 22 securities in the first three weeks and 26–27 securities in the final two weeks. The ALL_ELIGIBLE comparison portfolio held 110–132 securities per week.

## Interpretation
- The Financial Profile proxy did not beat the matched Technical Baseline or the equal-weight eligible universe in this short test.
- `FP_MOM_REV` was the strongest of the three Financial Profile variants, but it still lost 6.46% gross and 8.34% after the 20 bps/side cost assumption.
- No tested portfolio passed this short-period cost test. No candidate should be promoted.
- The result is not a robust conclusion about the long-run value of fundamentals: it contains only five weekly windows, two statement periods, and a screened subset of the Thai equity universe. It is not an OOS/frozen-holdout validation.

## Known limitations / next requirements
1. Screening rows remain labelled `REVIEW_REQUIRED` by the source workflow, even where the mechanical completeness filters pass. Human review and source-unit verification are still required before any production use.
2. The current PIT event history starts in October 2026; it is not a multi-year fundamentals history. A valid long-horizon backtest needs historical filing/discovery timestamps and restatement versions across multiple years.
3. The dataset does not yet supply complete PIT Value and Quality factors for the full universe. Do not backfill today's financial ratios into earlier years.
4. Reconfirm the current price feed and PIT universe/security master before extending the study; daily prices currently stop at 2026-12-03.
5. The daily open/close calculation is a bar-based proxy, not broker fill simulation. Cost stress is a fixed per-side assumption, not a calibrated implementation-shortfall estimate.
6. Keep TRAIN/DEV selection separate from OOS and final frozen HOLDOUT. Do not retune these weights on this five-week window.

## Decision
Keep LUNA Active strategy and Paper Trading state unchanged. The Financial Profile research branch can continue with broader PIT data acquisition, feature validation, and a longer walk-forward test, but these preliminary results are not evidence for promotion.
