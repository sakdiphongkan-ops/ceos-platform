#!/usr/bin/env python3
"""LUNA PIT Financial Profile factor v1 (research-only).

Input: one row per (date, symbol), already joined to a PIT-safe financial
snapshot. Required columns: date, symbol, sector, available_at.
This module scores cross-sectional financial profile and candidate alpha blends;
it does not place orders or modify LUNA's active signal.
"""
from __future__ import annotations

import argparse
from pathlib import Path
import pandas as pd

DOMAINS = {
    "quality": {
        "weight": 0.25,
        "features": {"roic": 1, "roe": 1, "roa": 1, "gpm": 1, "npm": 1, "cfo_margin": 1},
    },
    "safety": {
        "weight": 0.30,
        "features": {"fcf_yield": 1, "interest_cover": 1, "current_ratio": 1,
                     "de": -1, "net_debt_ebitda": -1},
    },
    "value": {
        "weight": 0.20,
        "features": {"earnings_yield": 1, "fcf_yield": 1, "pbv": -1},
    },
    "growth": {
        "weight": 0.25,
        "features": {"eps_g": 1, "rev_g": 1, "ni_g": 1},
    },
}
ALL_FEATURES = sorted({f for d in DOMAINS.values() for f in d["features"]})


def _rank_group(s: pd.Series, direction: int) -> pd.Series:
    x = pd.to_numeric(s, errors="coerce")
    # Percentile rank is robust to units and extreme raw values; reverse for
    # lower-is-better traits. Ties receive average rank.
    r = x.rank(method="average", pct=True)
    return r if direction > 0 else 1.0 - r


def score_financial_profile(
    panel: pd.DataFrame,
    min_group_size: int = 8,
    min_total_coverage: float = 0.65,
    min_domain_coverage: float = 0.50,
) -> pd.DataFrame:
    required = {"date", "symbol", "sector", "available_at"}
    missing = required - set(panel.columns)
    if missing:
        raise ValueError("MISSING_REQUIRED_COLUMNS:" + ",".join(sorted(missing)))
    out = panel.copy()
    out["date"] = pd.to_datetime(out["date"], errors="raise", utc=True)
    out["available_at"] = pd.to_datetime(out["available_at"], errors="coerce", utc=True)
    if out["available_at"].isna().any():
        raise ValueError("PIT_AVAILABLE_AT_MISSING")
    if (out["available_at"] > out["date"]).any():
        raise ValueError("LOOK_AHEAD_BIAS_DETECTED")
    out["symbol"] = out["symbol"].astype(str).str.upper().str.strip()
    out["sector"] = out["sector"].astype(str).str.strip()
    if out.duplicated(["date", "symbol"]).any():
        raise ValueError("DUPLICATE_DATE_SYMBOL_ROWS")

    groups = out.groupby(["date", "sector"], sort=False, dropna=False)
    group_size = groups["symbol"].transform("size")
    out["profile_group_size"] = group_size
    rank_cols = {}
    for feature in ALL_FEATURES:
        if feature not in out:
            out[feature] = pd.NA
        direction = next(
            direction for domain in DOMAINS.values()
            for f, direction in domain["features"].items() if f == feature
        )
        ranked = groups[feature].transform(lambda s: _rank_group(s, direction))
        rank_col = "rank_" + feature
        out[rank_col] = ranked.where(group_size >= min_group_size)
        rank_cols[feature] = rank_col

    coverage_cols = []
    domain_score_cols = []
    for name, domain in DOMAINS.items():
        fs = list(domain["features"])
        cols = [rank_cols[f] for f in fs]
        cov_col = name + "_coverage"
        score_col = name + "_score"
        out[cov_col] = out[cols].notna().sum(axis=1) / len(cols)
        out[score_col] = out[cols].mean(axis=1).where(out[cov_col] >= min_domain_coverage)
        coverage_cols.extend(cols)
        domain_score_cols.append(score_col)

    out["feature_coverage"] = out[list(rank_cols.values())].notna().sum(axis=1) / len(ALL_FEATURES)
    available_domains = out[domain_score_cols].notna().sum(axis=1)
    domain_weights = pd.Series({name + "_score": d["weight"] for name, d in DOMAINS.items()})
    weights_available = out[domain_score_cols].notna().mul(domain_weights, axis=1).sum(axis=1)
    weighted_sum = out[domain_score_cols].mul(domain_weights, axis=1).sum(axis=1, min_count=1)
    out["financial_profile_score"] = weighted_sum / weights_available.replace(0, pd.NA)
    out["financial_profile_valid"] = (
        (out["feature_coverage"] >= min_total_coverage)
        & (available_domains >= 3)
        & (group_size >= min_group_size)
    )
    out.loc[~out["financial_profile_valid"], "financial_profile_score"] = pd.NA

    # Within-sector profile rank is the filter percentile used by FP_FILTER_M1.
    out["financial_profile_rank"] = groups["financial_profile_score"].transform(
        lambda s: s.rank(method="average", pct=True)
    ).where(out["financial_profile_valid"])

    for f, direction in (("mom_120", 1), ("mom_20", -1), ("vol_20", -1)):
        if f not in out:
            out[f] = pd.NA
        out["rank_" + f] = groups[f].transform(lambda s: _rank_group(s, direction))
        out.loc[group_size < min_group_size, "rank_" + f] = pd.NA

    out["fp_filter_m1"] = out["financial_profile_valid"] & (out["financial_profile_rank"] >= 0.65)
    out["fp_mom_rev_score"] = (
        0.55 * out["financial_profile_rank"]
        + 0.30 * out["rank_mom_120"]
        + 0.15 * out["rank_mom_20"]
    )
    out["fp_defensive_score"] = (
        0.65 * out["financial_profile_rank"]
        + 0.20 * out["rank_mom_120"]
        + 0.15 * out["rank_vol_20"]
    )
    out.loc[~out["financial_profile_valid"], ["fp_mom_rev_score", "fp_defensive_score"]] = pd.NA
    return out


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--input", required=True, help="PIT-safe one-row-per-date-symbol CSV")
    ap.add_argument("--output", required=True)
    args = ap.parse_args()
    frame = pd.read_csv(args.input)
    scored = score_financial_profile(frame)
    target = Path(args.output)
    target.parent.mkdir(parents=True, exist_ok=True)
    scored.to_csv(target, index=False)
    print({
        "status": "COMPLETED",
        "rows": int(len(scored)),
        "valid_rows": int(scored["financial_profile_valid"].sum()),
        "symbols": int(scored["symbol"].nunique()),
        "dates": int(scored["date"].nunique()),
        "output": str(target),
        "mode": "research_only_no_orders",
    })


if __name__ == "__main__":
    main()
