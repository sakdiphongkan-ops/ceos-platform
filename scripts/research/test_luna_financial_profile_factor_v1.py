import unittest
import pandas as pd
from luna_financial_profile_factor_v1 import score_financial_profile


def sample_panel():
    rows = []
    decision = pd.Timestamp("2025-06-30T00:00:00Z")
    for i in range(8):
        rows.append({
            "date": decision, "symbol": f"T{i}", "sector": "INDUSTRIAL",
            "available_at": decision - pd.Timedelta(days=1),
            "roic": i + 1, "roe": i + 1, "roa": i + 1,
            "gpm": i + 1, "npm": i + 1, "cfo_margin": i + 1,
            "fcf_yield": i + 1, "interest_cover": i + 1, "current_ratio": i + 1,
            "de": 8 - i, "net_debt_ebitda": 8 - i,
            "earnings_yield": i + 1, "pbv": 8 - i,
            "eps_g": i + 1, "rev_g": i + 1, "ni_g": i + 1,
            "mom_120": i + 1, "mom_20": 8 - i, "vol_20": 8 - i,
        })
    return pd.DataFrame(rows)


class FinancialProfileFactorTests(unittest.TestCase):
    def test_scores_valid_and_bounded(self):
        result = score_financial_profile(sample_panel())
        valid = result[result.financial_profile_valid]
        self.assertEqual(len(valid), 8)
        self.assertTrue(valid.financial_profile_score.between(0, 1).all())

    def test_lower_is_better_is_reversed(self):
        result = score_financial_profile(sample_panel()).sort_values("symbol")
        # T7 has the lowest debt and therefore the highest reversed percentile.
        self.assertGreater(result.loc[result.symbol == "T7", "rank_de"].iloc[0],
                           result.loc[result.symbol == "T0", "rank_de"].iloc[0])

    def test_future_available_at_rejected(self):
        panel = sample_panel()
        panel.loc[0, "available_at"] = panel.loc[0, "date"] + pd.Timedelta(days=1)
        with self.assertRaisesRegex(ValueError, "LOOK_AHEAD_BIAS_DETECTED"):
            score_financial_profile(panel)

    def test_duplicate_symbol_date_rejected(self):
        panel = sample_panel()
        panel = pd.concat([panel, panel.iloc[[0]]], ignore_index=True)
        with self.assertRaisesRegex(ValueError, "DUPLICATE_DATE_SYMBOL_ROWS"):
            score_financial_profile(panel)

    def test_small_sector_group_is_not_scored(self):
        panel = sample_panel().iloc[:7].copy()
        result = score_financial_profile(panel)
        self.assertFalse(result.financial_profile_valid.any())


if __name__ == "__main__":
    unittest.main()
