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

Deno.test("SQL migration verifies exported payload semantics before manifest approval", async () => {
  const migration = await Deno.readTextFile(
    new URL("../../migrations/20261209190000_luna_monthly_factor_archive_ndjson_v2.sql", import.meta.url),
  );
  if (!migration.includes("luna_validate_monthly_factor_archive_ndjson_v2")) {
    throw new Error("PostgreSQL payload validator is missing");
  }
  if (!migration.includes("md5(coalesce(string_agg(to_jsonb(typed_rows)::text")) {
    throw new Error("Validator does not hash typed PostgreSQL rows");
  }
  if (!migration.includes("luna_restore_monthly_factor_archive_ndjson_v2")) {
    throw new Error("Atomic NDJSON restore function is missing");
  }
  if (!migration.includes("RESTORE_POST_INSERT_SOURCE_SIGNATURE_MISMATCH")) {
    throw new Error("Restore post-insert source-signature guard is missing");
  }
  if (/\\b(TRUNCATE|DROP)\\s+(TABLE|INDEX)\\b/i.test(migration)) {
    throw new Error("Archive v3 migration must not truncate or drop source data");
  }
  if (/DELETE\\s+FROM\\s+public\\.luna_research_prices/i.test(migration)) {
    throw new Error("Archive v3 migration must not delete Raw Historical Prices");
  }
});

Deno.test("nested escaped lookalike table_kind cannot spoof the wrapper kind", () => {
  const line = '{"table_kind":"FACTORS","row":{"symbol":"AAA","source":"provider payload says \\"table_kind\\":\\"RANKS\\"","close":0.123456789012345678901234567890123456789}}';
  if (countRowsByKind([line]).factors !== 1) {
    throw new Error("Nested text spoofed the NDJSON wrapper discriminator");
  }
  if (!line.includes("0.123456789012345678901234567890123456789")) {
    throw new Error("The original numeric lexeme was rewritten");
  }
});

Deno.test("SQL archive validator covers required typed fields and payload byte limits", async () => {
  const migration = await Deno.readTextFile(
    new URL("../../migrations/20261209190000_luna_monthly_factor_archive_ndjson_v2.sql", import.meta.url),
  );
  for (const token of [
    "octet_length(p_rows_ndjson) > 32 * 1024 * 1024",
    "p_raw_bytes <> octet_length(p_rows_ndjson)",
    "is_pit_verified IS NULL",
    "updated_at IS NULL",
    "adj_close IS NULL",
    "created_at IS NULL",
    "REVOKE ALL ON FUNCTION private.luna_validate_monthly_factor_archive_ndjson_v2",
    "GRANT EXECUTE ON FUNCTION private.luna_validate_monthly_factor_archive_ndjson_v2",
  ]) {
    if (!migration.includes(token)) {
      throw new Error("Missing archive integrity contract: " + token);
    }
  }
});

Deno.test("archive worker only resumes pre-existing objects after exact SHA-256 match", async () => {
  const worker = await Deno.readTextFile(
    new URL("./index.ts", import.meta.url),
  );
  if (!worker.includes("ARCHIVE_OBJECT_EXISTS_WITH_DIFFERENT_CONTENT")) {
    throw new Error("Worker does not reject conflicting orphaned objects");
  }
  if (!worker.includes("existingBytes.byteLength !== compressed.byteLength")) {
    throw new Error("Worker does not compare orphaned object byte length");
  }
  if (!worker.includes("await sha256(existingBytes) !== compressedSha")) {
    throw new Error("Worker does not compare orphaned object SHA-256");
  }
});
