import {
  buildArchiveObjectPath,
  countRowsByKind,
  joinNdjsonRows,
  splitNdjsonRows,
} from "./archive-format.ts";

Deno.test("NDJSON envelope helpers preserve long PostgreSQL numeric lexemes", () => {
  const factorLine =
    '{"table_kind":"FACTORS","row":{"symbol":"AAA","close":0.123456789012345678901234567890123456789}}';
  const rankLine =
    '{"table_kind":"RANKS","row":{"symbol":"AAA","forward_return":-0.0000000000000000001234567890123456789}}';
  const original = factorLine + "\n" + rankLine + "\n";

  const rows = splitNdjsonRows(original);
  if (rows[0] !== factorLine || rows[1] !== rankLine) {
    throw new Error("NDJSON line extraction changed source text");
  }
  if (joinNdjsonRows(rows) !== original) {
    throw new Error("NDJSON concatenation changed source text");
  }

  const counts = countRowsByKind(rows);
  if (counts.factors !== 1 || counts.ranks !== 1) {
    throw new Error("NDJSON table-kind counters are incorrect");
  }
  if (!rows[0].includes("0.123456789012345678901234567890123456789")) {
    throw new Error("Factor NUMERIC lexeme was not preserved");
  }
  if (!rows[1].includes("-0.0000000000000000001234567890123456789")) {
    throw new Error("Rank NUMERIC lexeme was not preserved");
  }
});

Deno.test("archive object path is isolated from v1 objects", () => {
  const path = buildArchiveObjectPath(
    "1af83c59-a56f-461f-b03e-f3d04e67e384",
    "2026-01-01",
  );
  if (
    path !==
      "luna-monthly-research-factors-v3/1af83c59-a56f-461f-b03e-f3d04e67e384/2026-01-01.ndjson.gz"
  ) {
    throw new Error("V3 archive path mismatch");
  }
  if (path.includes("luna-monthly-research-factors-v1/")) {
    throw new Error("V3 archive must not overwrite V1 objects");
  }
});

Deno.test("invalid NDJSON wrapper is rejected", () => {
  let failed = false;
  try {
    countRowsByKind(['{"table_kind":"UNKNOWN","row":{}}']);
  } catch {
    failed = true;
  }
  if (!failed) throw new Error("Invalid table kind was accepted");
});
