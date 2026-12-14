from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
NORMALIZER = ROOT / "scripts" / "research" / "normalize_set_pit_fundamentals_v1.py"
VALIDATOR = ROOT / "scripts" / "research" / "validate_pit_fundamentals_v1.py"
SCHEMA = ROOT / "data" / "contracts" / "luna_pit_fundamentals_v1.schema.json"


class PitNormalizerContractTests(unittest.TestCase):
    def test_normalized_set_row_passes_schema_and_validator(self):
        with tempfile.TemporaryDirectory(prefix="luna-pit-contract-") as directory:
            tmp = Path(directory)
            source = tmp / "set-response.json"
            normalized = tmp / "pit-fundamentals.csv"
            reports = tmp / "reports"
            source.write_text(
                json.dumps({
                    "data": [{
                        "symbol": "PTT",
                        "asOfDate": "2026-09-30",
                        "fiscalYear": 2026,
                        "quarter": 3,
                        "roe": "12.5",
                        "currentRatio": "1.4"
                    }]
                }),
                encoding="utf-8",
            )

            normalize = subprocess.run(
                [
                    sys.executable, str(NORMALIZER),
                    "--input", str(source),
                    "--output", str(normalized),
                    "--available-at", "2026-12-11T16:00:00+07:00",
                    "--source-endpoint", "/api/fundamental-data"
                ],
                cwd=ROOT, capture_output=True, text=True, check=False,
            )
            self.assertEqual(normalize.returncode, 0, normalize.stdout + normalize.stderr)
            self.assertTrue(normalized.exists())

            import pandas as pd
            rows = pd.read_csv(normalized)
            self.assertEqual(rows.loc[0, "source_endpoint"], "/api/fundamental-data")
            self.assertEqual(rows.loc[0, "symbol"], "PTT")

            schema = json.loads(SCHEMA.read_text(encoding="utf-8"))
            properties = schema["properties"]
            self.assertIn("source_endpoint", properties)
            self.assertEqual(properties["source_endpoint"]["type"], ["string", "null"])
            self.assertFalse(schema.get("additionalProperties", True))

            validate = subprocess.run(
                [
                    sys.executable, str(VALIDATOR),
                    "--input", str(normalized),
                    "--output", str(reports)
                ],
                cwd=ROOT, capture_output=True, text=True, check=False,
            )
            self.assertEqual(validate.returncode, 0, validate.stdout + validate.stderr)
            report = json.loads((reports / "pit-fundamentals-validation.json").read_text(encoding="utf-8"))
            self.assertEqual(report["status"], "COMPLETED")
            self.assertEqual(report["rows"], 1)


if __name__ == "__main__":
    unittest.main()
