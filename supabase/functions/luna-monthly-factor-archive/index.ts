import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SECRET_KEYS = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}");
const SERVICE_KEY = SECRET_KEYS["default"] ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const BUCKET = "luna-derived-archive";
const DATASET_ID = "1af83c59-a56f-461f-b03e-f3d04e67e384";
const CUTOFF = "2026-06-01";
const MAX_FILE_BYTES = 50 * 1024 * 1024;
const PAGE_SIZE = 1000;

const supabase = createClient(SUPABASE_URL, SERVICE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function authorize(req: Request): Promise<boolean> {
  const token = req.headers.get("x-luna-scheduler") ?? "";
  if (!token) return false;
  const { data, error } = await supabase.rpc("luna_validate_research_scheduler_token", { p_token: token });
  return !error && data === true;
}

async function ensurePrivateBucket() {
  const existing = await supabase.storage.getBucket(BUCKET);
  if (!existing.error) {
    if (existing.data?.public === true) throw new Error("ARCHIVE_BUCKET_MUST_BE_PRIVATE");
    return;
  }
  const created = await supabase.storage.createBucket(BUCKET, {
    public: false,
    fileSizeLimit: MAX_FILE_BYTES,
    allowedMimeTypes: ["application/gzip"],
  });
  if (created.error) {
    const retry = await supabase.storage.getBucket(BUCKET);
    if (retry.error || retry.data?.public === true) {
      throw new Error("PRIVATE_ARCHIVE_BUCKET_CREATE_FAILED: " + created.error.message);
    }
  }
}

async function gzip(raw: Uint8Array): Promise<Uint8Array> {
  const output = await new Response(
    new Blob([raw]).stream().pipeThrough(new CompressionStream("gzip")),
  ).arrayBuffer();
  return new Uint8Array(output);
}

async function gunzip(compressed: Uint8Array): Promise<Uint8Array> {
  const output = await new Response(
    new Blob([compressed]).stream().pipeThrough(new DecompressionStream("gzip")),
  ).arrayBuffer();
  return new Uint8Array(output);
}

function decodeUtf8(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

function validateMonth(value: unknown): string {
  const month = String(value ?? "");
  if (!/^\d{4}-\d{2}-01$/.test(month)) throw new Error("MONTH_END_MUST_BE_FIRST_DAY_OF_MONTH");
  const parsed = new Date(month + "T00:00:00Z");
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== month) {
    throw new Error("INVALID_MONTH_END");
  }
  if (month >= CUTOFF) throw new Error("MONTH_WITHIN_ONLINE_RETENTION_WINDOW");
  return month;
}

type Signature = {
  dataset_id: string;
  month_end: string;
  factor_row_count: number;
  factor_source_md5: string;
  rank_row_count: number;
  rank_source_md5: string;
};

async function getSignature(monthEnd: string): Promise<Signature> {
  const { data, error } = await supabase.rpc("luna_get_monthly_factor_archive_signature_v1", {
    p_dataset_id: DATASET_ID,
    p_month_end: monthEnd,
  });
  if (error || !data) throw new Error("SOURCE_SIGNATURE_READ_FAILED: " + (error?.message ?? "no data"));
  return data as Signature;
}

async function exportKind(monthEnd: string, tableKind: "FACTORS" | "RANKS"): Promise<Record<string, unknown>[]> {
  let afterSymbol: string | null = null;
  let afterVersion: string | null = null;
  const rows: Record<string, unknown>[] = [];
  let pages = 0;

  while (true) {
    if (pages >= 10) throw new Error("ARCHIVE_PAGE_LIMIT_EXCEEDED");
    const { data, error } = await supabase.rpc("luna_export_monthly_factor_archive_page_v1", {
      p_dataset_id: DATASET_ID,
      p_month_end: monthEnd,
      p_table_kind: tableKind,
      p_after_symbol: afterSymbol,
      p_after_rank_version: afterVersion,
      p_limit: PAGE_SIZE,
    });
    if (error) throw new Error("ARCHIVE_PAGE_READ_FAILED: " + error.message);

    const page = (data ?? {}) as {
      rows?: Record<string, unknown>[];
      row_count?: number;
      next_symbol?: string | null;
      next_rank_version?: string | null;
      done?: boolean;
    };
    const pageRows = Array.isArray(page.rows) ? page.rows : [];
    rows.push(...pageRows);
    pages++;

    if (page.done === true || pageRows.length === 0) break;
    if (!page.next_symbol) throw new Error("ARCHIVE_PAGE_CURSOR_MISSING");
    afterSymbol = page.next_symbol;
    afterVersion = tableKind === "RANKS" ? (page.next_rank_version ?? null) : null;
  }
  return rows;
}

function validateRows(rows: Record<string, unknown>[], monthEnd: string, kind: "FACTORS" | "RANKS") {
  for (const row of rows) {
    if (row.dataset_id !== DATASET_ID || row.month_end !== monthEnd) {
      throw new Error("ARCHIVE_ROW_DATASET_OR_MONTH_MISMATCH");
    }
    if (kind === "FACTORS" && typeof row.feature_version !== "string") {
      throw new Error("ARCHIVE_FACTOR_FEATURE_VERSION_MISSING");
    }
    if (kind === "RANKS" && typeof row.rank_version !== "string") {
      throw new Error("ARCHIVE_RANK_VERSION_MISSING");
    }
  }
}

async function archiveMonth(monthEnd: string) {
  await ensurePrivateBucket();
  const before = await getSignature(monthEnd);
  const factorRows = await exportKind(monthEnd, "FACTORS");
  const rankRows = await exportKind(monthEnd, "RANKS");

  if (factorRows.length !== Number(before.factor_row_count) || rankRows.length !== Number(before.rank_row_count)) {
    throw new Error("ARCHIVE_PAGE_ROW_COUNT_MISMATCH");
  }
  validateRows(factorRows, monthEnd, "FACTORS");
  validateRows(rankRows, monthEnd, "RANKS");

  const lines: string[] = [];
  for (const row of factorRows) lines.push(JSON.stringify({ table_kind: "FACTORS", row }));
  for (const row of rankRows) lines.push(JSON.stringify({ table_kind: "RANKS", row }));
  if (lines.length === 0) throw new Error("NO_ROWS_FOR_MONTH");

  const raw = new TextEncoder().encode(lines.join("\n") + "\n");
  const compressed = await gzip(raw);
  if (compressed.byteLength > MAX_FILE_BYTES) throw new Error("ARCHIVE_FILE_EXCEEDS_50MB_LIMIT");

  const rawSha = await sha256(raw);
  const compressedSha = await sha256(compressed);
  const objectPath = "luna-monthly-research-factors-v1/" + DATASET_ID + "/" + monthEnd + ".ndjson.gz";

  const upload = await supabase.storage.from(BUCKET).upload(
    objectPath,
    new Blob([compressed], { type: "application/gzip" }),
    { upsert: true, contentType: "application/gzip", cacheControl: "0" },
  );
  if (upload.error) throw new Error("ARCHIVE_UPLOAD_FAILED: " + upload.error.message);

  const downloaded = await supabase.storage.from(BUCKET).download(objectPath);
  if (downloaded.error || !downloaded.data) throw new Error("ARCHIVE_READBACK_FAILED: " + (downloaded.error?.message ?? "no object"));
  const readbackCompressed = new Uint8Array(await downloaded.data.arrayBuffer());
  if (await sha256(readbackCompressed) !== compressedSha) throw new Error("ARCHIVE_COMPRESSED_SHA256_MISMATCH");

  const readbackRaw = await gunzip(readbackCompressed);
  if (await sha256(readbackRaw) !== rawSha) throw new Error("ARCHIVE_RAW_SHA256_MISMATCH");
  const readbackLines = decodeUtf8(readbackRaw).split("\n").filter((line) => line.length > 0);
  if (readbackLines.length !== lines.length) throw new Error("ARCHIVE_READBACK_LINE_COUNT_MISMATCH");

  let factorCount = 0;
  let rankCount = 0;
  for (const line of readbackLines) {
    const item = JSON.parse(line) as { table_kind?: string; row?: Record<string, unknown> };
    if (!item.row) throw new Error("ARCHIVE_ROW_JSON_INVALID");
    if (item.table_kind === "FACTORS") factorCount++;
    else if (item.table_kind === "RANKS") rankCount++;
    else throw new Error("ARCHIVE_ROW_KIND_INVALID");
  }
  if (factorCount !== factorRows.length || rankCount !== rankRows.length) {
    throw new Error("ARCHIVE_TABLE_KIND_COUNT_MISMATCH");
  }

  const after = await getSignature(monthEnd);
  if (
    Number(after.factor_row_count) !== factorRows.length ||
    Number(after.rank_row_count) !== rankRows.length ||
    after.factor_source_md5 !== before.factor_source_md5 ||
    after.rank_source_md5 !== before.rank_source_md5
  ) throw new Error("SOURCE_CHANGED_DURING_ARCHIVE");

  const { data: manifest, error: manifestError } = await supabase.rpc(
    "luna_record_monthly_factor_archive_manifest_v1",
    {
      p_dataset_id: DATASET_ID,
      p_month_end: monthEnd,
      p_bucket_id: BUCKET,
      p_object_path: objectPath,
      p_factor_row_count: factorRows.length,
      p_rank_row_count: rankRows.length,
      p_raw_bytes: readbackRaw.byteLength,
      p_compressed_bytes: readbackCompressed.byteLength,
      p_factor_source_md5: before.factor_source_md5,
      p_rank_source_md5: before.rank_source_md5,
      p_raw_sha256: rawSha,
      p_compressed_sha256: compressedSha,
    },
  );
  if (manifestError) throw new Error("ARCHIVE_MANIFEST_WRITE_FAILED: " + manifestError.message);

  return {
    month_end: monthEnd,
    factor_rows: factorRows.length,
    rank_rows: rankRows.length,
    total_rows: lines.length,
    raw_bytes: readbackRaw.byteLength,
    compressed_bytes: readbackCompressed.byteLength,
    factor_source_md5: before.factor_source_md5,
    rank_source_md5: before.rank_source_md5,
    raw_sha256: rawSha,
    compressed_sha256: compressedSha,
    object_path: objectPath,
    readback_verified: true,
    manifest,
  };
}

async function restoreMonth(monthEnd: string) {
  const { data: manifest, error } = await supabase.rpc("luna_get_monthly_factor_archive_manifest_v1", {
    p_dataset_id: DATASET_ID,
    p_month_end: monthEnd,
  });
  if (error || !manifest || manifest.status !== "VERIFIED") throw new Error("VERIFIED_MONTHLY_FACTOR_ARCHIVE_REQUIRED");

  const { data: blob, error: downloadError } = await supabase.storage.from(String(manifest.bucket_id)).download(String(manifest.object_path));
  if (downloadError || !blob) throw new Error("RESTORE_DOWNLOAD_FAILED: " + (downloadError?.message ?? "no object"));
  const compressed = new Uint8Array(await blob.arrayBuffer());
  if (await sha256(compressed) !== manifest.compressed_sha256) throw new Error("RESTORE_COMPRESSED_SHA256_MISMATCH");
  const raw = await gunzip(compressed);
  if (await sha256(raw) !== manifest.raw_sha256) throw new Error("RESTORE_RAW_SHA256_MISMATCH");
  if (raw.byteLength !== Number(manifest.raw_bytes)) throw new Error("RESTORE_RAW_SIZE_MISMATCH");

  const lines = decodeUtf8(raw).split("\n").filter((line) => line.length > 0);
  const factors: Record<string, unknown>[] = [];
  const ranks: Record<string, unknown>[] = [];
  for (const line of lines) {
    const item = JSON.parse(line) as { table_kind?: string; row?: Record<string, unknown> };
    if (!item.row || item.row.dataset_id !== DATASET_ID || item.row.month_end !== monthEnd) {
      throw new Error("RESTORE_ROW_DATASET_OR_MONTH_MISMATCH");
    }
    if (item.table_kind === "FACTORS") factors.push(item.row);
    else if (item.table_kind === "RANKS") ranks.push(item.row);
    else throw new Error("RESTORE_ROW_KIND_INVALID");
  }

  if (factors.length !== Number(manifest.factor_row_count) || ranks.length !== Number(manifest.rank_row_count)) {
    throw new Error("RESTORE_TABLE_ROW_COUNT_MISMATCH");
  }

  let factorRestored = 0;
  let rankRestored = 0;
  for (let i = 0; i < factors.length; i += 300) {
    const { data, error: restoreError } = await supabase.rpc("luna_restore_monthly_factor_archive_page_v1", {
      p_dataset_id: DATASET_ID, p_month_end: monthEnd, p_table_kind: "FACTORS", p_rows: factors.slice(i, i + 300),
    });
    if (restoreError) throw new Error("RESTORE_FACTORS_FAILED: " + restoreError.message);
    factorRestored += Number(data?.restored_rows ?? 0);
  }
  for (let i = 0; i < ranks.length; i += 300) {
    const { data, error: restoreError } = await supabase.rpc("luna_restore_monthly_factor_archive_page_v1", {
      p_dataset_id: DATASET_ID, p_month_end: monthEnd, p_table_kind: "RANKS", p_rows: ranks.slice(i, i + 300),
    });
    if (restoreError) throw new Error("RESTORE_RANKS_FAILED: " + restoreError.message);
    rankRestored += Number(data?.restored_rows ?? 0);
  }

  // PostgreSQL NUMERIC values may lose scale when passing through JS Number.
  // Recompute rank-derived fields from the exact restored factor source rows,
  // preserving the archived created_at values and PIT-unverified status.
  const { data: rebuilt, error: rebuildError } = await supabase.rpc(
    "luna_rebuild_monthly_factor_ranks_v1",
    { p_dataset_id: DATASET_ID, p_month_end: monthEnd },
  );
  if (rebuildError) throw new Error("RESTORE_RANK_PRECISION_REBUILD_FAILED: " + rebuildError.message);

  const after = await getSignature(monthEnd);
  if (
    Number(after.factor_row_count) !== Number(manifest.factor_row_count) ||
    Number(after.rank_row_count) !== Number(manifest.rank_row_count) ||
    after.factor_source_md5 !== manifest.factor_source_md5 ||
    after.rank_source_md5 !== manifest.rank_source_md5
  ) throw new Error("RESTORE_SOURCE_SIGNATURE_MISMATCH");

  return { month_end: monthEnd, factor_rows_restored: factorRestored, rank_rows_restored: rankRestored, rank_precision_rebuild: rebuilt, verified: true };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return json({ ok: true });
  if (req.method !== "POST") return json({ ok: false, error: "POST_REQUIRED" }, 405);
  if (!SERVICE_KEY) return json({ ok: false, error: "SERVICE_ROLE_KEY_MISSING" }, 500);
  if (!(await authorize(req))) return json({ ok: false, error: "UNAUTHORIZED_SCHEDULER" }, 401);

  try {
    const body = await req.json();
    const action = String(body?.action ?? "");

    if (action === "list_months") {
      const { data, error } = await supabase.rpc("luna_list_monthly_factor_archive_months_v1", {
        p_dataset_id: DATASET_ID, p_before: CUTOFF,
      });
      if (error) throw new Error("LIST_MONTHS_FAILED: " + error.message);
      return json({ ok: true, cutoff: CUTOFF, months: data ?? [] });
    }

    if (action === "archive_month") {
      const monthEnd = validateMonth(body?.month_end);
      return json({ ok: true, result: await archiveMonth(monthEnd) });
    }

    if (action === "restore_month") {
      if (body?.confirm_restore !== true) return json({ ok: false, error: "CONFIRM_RESTORE_REQUIRED" }, 400);
      const monthEnd = validateMonth(body?.month_end);
      return json({ ok: true, result: await restoreMonth(monthEnd) });
    }

    if (action === "prune_before") {
      if (body?.confirm_prune !== true) return json({ ok: false, error: "CONFIRM_PRUNE_REQUIRED" }, 400);
      const { data, error } = await supabase.rpc("luna_prune_monthly_factor_archive_v1", {
        p_dataset_id: DATASET_ID,
        p_before: CUTOFF,
      });
      if (error) throw new Error("SAFE_PRUNE_REFUSED: " + error.message);
      return json({ ok: true, result: data });
    }

    return json({ ok: false, error: "UNKNOWN_ACTION" }, 400);
  } catch (error) {
    return json({ ok: false, error: error instanceof Error ? error.message : String(error) }, 500);
  }
});
