export type TableKind = "FACTORS" | "RANKS";

export function splitNdjsonRows(payload: string): string[] {
  if (typeof payload !== "string" || payload.length === 0) {
    throw new Error("ARCHIVE_PAYLOAD_EMPTY");
  }
  const rows = payload.split(/\r?\n/).filter((line) => line.length > 0);
  if (rows.length === 0) throw new Error("ARCHIVE_PAYLOAD_EMPTY");
  return rows;
}

// Inspect only the envelope discriminator. Never JSON.parse and re-stringify
// the nested row: PostgreSQL NUMERIC lexemes must remain byte-for-byte intact.
// Parse only to read the wrapper discriminator. The original line is kept
// untouched, and the nested row is never re-stringified, so NUMERIC lexemes
// remain byte-for-byte intact.
export function tableKindForLine(line: string): TableKind {
  let envelope: unknown;
  try {
    envelope = JSON.parse(line);
  } catch {
    throw new Error("ARCHIVE_ROW_JSON_INVALID");
  }
  if (typeof envelope !== "object" || envelope === null || Array.isArray(envelope)) {
    throw new Error("ARCHIVE_ROW_WRAPPER_INVALID");
  }
  const kind = (envelope as { table_kind?: unknown }).table_kind;
  if (kind !== "FACTORS" && kind !== "RANKS") {
    throw new Error("ARCHIVE_ROW_KIND_INVALID");
  }
  const row = (envelope as { row?: unknown }).row;
  if (typeof row !== "object" || row === null || Array.isArray(row)) {
    throw new Error("ARCHIVE_ROW_CONTENT_INVALID");
  }
  return kind;
}
export function countRowsByKind(rows: string[]): { factors: number; ranks: number } {
  let factors = 0;
  let ranks = 0;
  for (const row of rows) {
    const kind = tableKindForLine(row);
    if (kind === "FACTORS") factors++;
    else ranks++;
  }
  return { factors, ranks };
}

export function joinNdjsonRows(rows: string[]): string {
  if (rows.length === 0) throw new Error("ARCHIVE_PAYLOAD_EMPTY");
  // Preserve each PostgreSQL-produced row string; no parse/stringify step.
  return rows.join("\n") + "\n";
}

export function buildArchiveObjectPath(datasetId: string, monthEnd: string): string {
  if (!/^[0-9a-f-]{36}$/i.test(datasetId)) throw new Error("INVALID_DATASET_ID");
  if (!/^\d{4}-\d{2}-01$/.test(monthEnd)) throw new Error("INVALID_MONTH_END");
  return `luna-monthly-research-factors-v3/${datasetId}/${monthEnd}.ndjson.gz`;
}
