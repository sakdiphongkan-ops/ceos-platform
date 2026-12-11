import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import {
  buildArchiveObjectPath,
  countRowsByKind,
  joinNdjsonRows,
  splitNdjsonRows,
} from "./archive-format.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SECRET_KEYS = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}");
const SERVICE_KEY = SECRET_KEYS["default"] ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const BUCKET = "luna-derived-archive";
const DATASET_ID = "1af83c59-a56f-461f-b03e-f3d04e67e384";
const CUTOFF = "2026-06-01";
const MAX_FILE_BYTES = 50 * 1024 * 1024;
const MAX_RAW_PAYLOAD_BYTES = 32 * 1024 * 1024;
const PAGE_SIZE = 500;

const supabase = createClient(SUPABASE_URL, SERVICE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

function ownedArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return buffer;
}

async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", ownedArrayBuffer(bytes));
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function authorize(req: Request): Promise<boolean> {
  const token = req.headers.get("x-luna-scheduler") ?? "";
  if (!token) return false;
  const { data, error } = await supabase.rpc("luna_validate_research_scheduler_token", {
    p_token: token,
  });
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
    new Blob([ownedArrayBuffer(raw)]).stream().pipeThrough(new CompressionStream("gzip")),
  ).arrayBuffer();
  return new Uint8Array(output);
}

async function gunzip(compressed: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([ownedArrayBuffer(compressed)]).stream()
    .pipeThrough(new DecompressionStream("gzip"));
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_RAW_PAYLOAD_BYTES) {
        await reader.cancel();
        throw new Error("ARCHIVE_RAW_PAYLOAD_EXCEEDS_32MB_LIMIT");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

function decodeUtf8(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

function validateMonth(value: unknown): string {
  const month = String(value ?? "");
  if (!/^\d{4}-\d{2}-01$/.test(month)) {
    throw new Error("MONTH_END_MUST_BE_FIRST_DAY_OF_MONTH");
  }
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
  if (error || !data) {
    throw new Error("SOURCE_SIGNATURE_READ_FAILED: " + (error?.message ?? "no data"));
  }
  return data as Signature;
}

async function getManifest(monthEnd: string) {
  const { data, error } = await supabase.rpc("luna_get_monthly_factor_archive_manifest_v2", {
    p_dataset_id: DATASET_ID,
    p_month_end: monthEnd,
  });
  if (error) throw new Error("V2_ARCHIVE_MANIFEST_READ_FAILED: " + error.message);
  return data ?? {};
}

// The SQL RPC returns one PostgreSQL-rendered NDJSON string per page.
// Never turn each row into a JS object: retain PostgreSQL NUMERIC text exactly.
async function exportKindNdjson(
  monthEnd: string,
  tableKind: "FACTORS" | "RANKS",
): Promise<string[]> {
  let afterSymbol: string | null = null;
  let afterRankVersion: string | null = null;
  const rows: string[] = [];
  let pages = 0;

  while (true) {
    if (pages >= 10) throw new Error("ARCHIVE_PAGE_LIMIT_EXCEEDED");
    const { data, error } = await supabase.rpc(
      "luna_export_monthly_factor_archive_ndjson_page_v2",
      {
        p_dataset_id: DATASET_ID,
        p_month_end: monthEnd,
        p_table_kind: tableKind,
        p_after_symbol: afterSymbol,
        p_after_rank_version: afterRankVersion,
        p_limit: PAGE_SIZE,
      },
    );
    if (error) throw new Error("ARCHIVE_PAGE_READ_FAILED: " + error.message);

    const page = (data ?? {}) as {
      rows_ndjson?: string;
      row_count?: number;
      next_symbol?: string | null;
      next_rank_version?: string | null;
      done?: boolean;
    };
    const pageText = String(page.rows_ndjson ?? "");
    const pageRows = pageText.length > 0 ? splitNdjsonRows(pageText) : [];
    if (pageRows.length !== Number(page.row_count ?? 0)) {
      throw new Error("ARCHIVE_PAGE_ROW_COUNT_MISMATCH");
    }
    rows.push(...pageRows);
    pages++;

    if (page.done === true || pageRows.length === 0) break;
    if (!page.next_symbol) throw new Error("ARCHIVE_PAGE_CURSOR_MISSING");
    afterSymbol = page.next_symbol;
    afterRankVersion = tableKind === "RANKS" ? (page.next_rank_version ?? null) : null;
  }
  return rows;
}

async function archiveMonth(monthEnd: string) {
  await ensurePrivateBucket();

  const existingManifest = await getManifest(monthEnd);
  if (existingManifest?.status === "VERIFIED") {
    const objectPath = String(existingManifest.object_path ?? "");
    const { data: existingBlob, error: existingError } = await supabase.storage
      .from(BUCKET)
      .download(objectPath);
    if (existingError || !existingBlob) {
      throw new Error("VERIFIED_V2_MANIFEST_OBJECT_MISSING: " + (existingError?.message ?? "no object"));
    }
    if (
      existingManifest.bucket_id !== BUCKET
      || objectPath !== buildArchiveObjectPath(DATASET_ID, monthEnd)
      || existingManifest.payload_format !== "POSTGRES_ROW_NDJSON_V2"
    ) {
      throw new Error("EXISTING_V2_ARCHIVE_MANIFEST_SCOPE_MISMATCH");
    }
    const existingBytes = new Uint8Array(await existingBlob.arrayBuffer());
    if (
      await sha256(existingBytes) !== existingManifest.compressed_sha256
      || existingBytes.byteLength !== Number(existingManifest.compressed_bytes)
    ) {
      throw new Error("EXISTING_V2_ARCHIVE_OBJECT_INTEGRITY_MISMATCH");
    }
    const existingRaw = await gunzip(existingBytes);
    if (
      await sha256(existingRaw) !== existingManifest.raw_sha256
      || existingRaw.byteLength !== Number(existingManifest.raw_bytes)
    ) {
      throw new Error("EXISTING_V2_ARCHIVE_RAW_INTEGRITY_MISMATCH");
    }
    const existingText = decodeUtf8(existingRaw);
    // Re-run PostgreSQL semantic signature verification on an idempotent
    // archive request; a file hash alone does not validate typed row content.
    const { data: revalidated, error: revalidateError } = await supabase.rpc(
      "luna_record_monthly_factor_archive_manifest_v2",
      {
        p_dataset_id: DATASET_ID,
        p_month_end: monthEnd,
        p_bucket_id: BUCKET,
        p_object_path: objectPath,
        p_rows_ndjson: existingText,
        p_raw_bytes: existingRaw.byteLength,
        p_compressed_bytes: existingBytes.byteLength,
        p_raw_sha256: existingManifest.raw_sha256,
        p_compressed_sha256: existingManifest.compressed_sha256,
      },
    );
    if (revalidateError) {
      throw new Error("EXISTING_V2_ARCHIVE_POSTGRES_REVALIDATION_FAILED: " + revalidateError.message);
    }
    return {
      month_end: monthEnd,
      status: "ALREADY_ARCHIVED_AND_SEMANTICALLY_REVALIDATED",
      object_path: objectPath,
      compressed_bytes: existingBytes.byteLength,
      compressed_sha256: existingManifest.compressed_sha256,
      postgres_validation: revalidated,
    };
  }

  const before = await getSignature(monthEnd);
  const factorRows = await exportKindNdjson(monthEnd, "FACTORS");
  const rankRows = await exportKindNdjson(monthEnd, "RANKS");
  const factorCounts = countRowsByKind(factorRows);
  const rankCounts = countRowsByKind(rankRows);

  if (factorCounts.factors !== factorRows.length || factorCounts.ranks !== 0) {
    throw new Error("FACTOR_PAGE_CONTAINS_WRONG_TABLE_KIND");
  }
  if (rankCounts.ranks !== rankRows.length || rankCounts.factors !== 0) {
    throw new Error("RANK_PAGE_CONTAINS_WRONG_TABLE_KIND");
  }
  if (
    factorRows.length !== Number(before.factor_row_count)
    || rankRows.length !== Number(before.rank_row_count)
    || factorRows.length === 0
    || rankRows.length === 0
  ) {
    throw new Error("ARCHIVE_SOURCE_ROW_COUNT_MISMATCH");
  }

  const rawText = joinNdjsonRows([...factorRows, ...rankRows]);
  const raw = new TextEncoder().encode(rawText);
  if (raw.byteLength > MAX_RAW_PAYLOAD_BYTES) {
    throw new Error("ARCHIVE_RAW_PAYLOAD_EXCEEDS_32MB_RPC_LIMIT");
  }
  const compressed = await gzip(raw);
  if (compressed.byteLength > MAX_FILE_BYTES) throw new Error("ARCHIVE_FILE_EXCEEDS_50MB_LIMIT");

  const rawSha = await sha256(raw);
  const compressedSha = await sha256(compressed);
  const objectPath = buildArchiveObjectPath(DATASET_ID, monthEnd);

  // Do not overwrite an object that might already be part of a verified archive.
  const upload = await supabase.storage.from(BUCKET).upload(
    objectPath,
    new Blob([ownedArrayBuffer(compressed)], { type: "application/gzip" }),
    { upsert: false, contentType: "application/gzip", cacheControl: "0" },
  );
  if (upload.error) {
    // A previous attempt may have uploaded the object but failed before writing
    // the semantic manifest. Resume only when the existing object is byte-identical.
    const existing = await supabase.storage.from(BUCKET).download(objectPath);
    if (existing.error || !existing.data) {
      throw new Error("ARCHIVE_UPLOAD_FAILED: " + upload.error.message);
    }
    const existingBytes = new Uint8Array(await existing.data.arrayBuffer());
    if (
      existingBytes.byteLength !== compressed.byteLength
      || await sha256(existingBytes) !== compressedSha
    ) {
      throw new Error("ARCHIVE_OBJECT_EXISTS_WITH_DIFFERENT_CONTENT");
    }
  }

  const downloaded = await supabase.storage.from(BUCKET).download(objectPath);
  if (downloaded.error || !downloaded.data) {
    throw new Error("ARCHIVE_READBACK_FAILED: " + (downloaded.error?.message ?? "no object"));
  }
  const readbackCompressed = new Uint8Array(await downloaded.data.arrayBuffer());
  if (
    await sha256(readbackCompressed) !== compressedSha
    || readbackCompressed.byteLength !== compressed.byteLength
  ) {
    throw new Error("ARCHIVE_COMPRESSED_SHA256_MISMATCH");
  }

  const readbackRaw = await gunzip(readbackCompressed);
  if (await sha256(readbackRaw) !== rawSha || readbackRaw.byteLength !== raw.byteLength) {
    throw new Error("ARCHIVE_RAW_SHA256_MISMATCH");
  }
  const readbackText = decodeUtf8(readbackRaw);
  if (readbackText !== rawText) throw new Error("ARCHIVE_NDJSON_READBACK_TEXT_MISMATCH");

  const readbackRows = splitNdjsonRows(readbackText);
  const counts = countRowsByKind(readbackRows);
  if (
    counts.factors !== Number(before.factor_row_count)
    || counts.ranks !== Number(before.rank_row_count)
    || readbackRows.length !== factorRows.length + rankRows.length
  ) {
    throw new Error("ARCHIVE_READBACK_KIND_COUNTS_MISMATCH");
  }

  const after = await getSignature(monthEnd);
  if (
    Number(after.factor_row_count) !== Number(before.factor_row_count)
    || Number(after.rank_row_count) !== Number(before.rank_row_count)
    || after.factor_source_md5 !== before.factor_source_md5
    || after.rank_source_md5 !== before.rank_source_md5
  ) {
    throw new Error("SOURCE_CHANGED_DURING_ARCHIVE");
  }

  // PostgreSQL parses the exact readback NDJSON, rebuilds typed rows and verifies
  // source row counts + MD5 before it can create a VERIFIED v2 manifest.
  const { data: manifest, error: manifestError } = await supabase.rpc(
    "luna_record_monthly_factor_archive_manifest_v2",
    {
      p_dataset_id: DATASET_ID,
      p_month_end: monthEnd,
      p_bucket_id: BUCKET,
      p_object_path: objectPath,
      p_rows_ndjson: readbackText,
      p_raw_bytes: readbackRaw.byteLength,
      p_compressed_bytes: readbackCompressed.byteLength,
      p_raw_sha256: rawSha,
      p_compressed_sha256: compressedSha,
    },
  );
  if (manifestError) {
    throw new Error("POSTGRES_PAYLOAD_VERIFICATION_OR_MANIFEST_FAILED: " + manifestError.message);
  }

  return {
    month_end: monthEnd,
    factor_rows: factorRows.length,
    rank_rows: rankRows.length,
    raw_bytes: readbackRaw.byteLength,
    compressed_bytes: readbackCompressed.byteLength,
    factor_source_md5: before.factor_source_md5,
    rank_source_md5: before.rank_source_md5,
    raw_sha256: rawSha,
    compressed_sha256: compressedSha,
    object_path: objectPath,
    postgres_payload_verified: true,
    manifest,
  };
}

async function restoreMonth(monthEnd: string) {
  const manifest = await getManifest(monthEnd);
  if (!manifest || manifest.status !== "VERIFIED") {
    throw new Error("VERIFIED_V2_MONTHLY_FACTOR_ARCHIVE_REQUIRED");
  }
  if (
    manifest.bucket_id !== BUCKET
    || manifest.object_path !== buildArchiveObjectPath(DATASET_ID, monthEnd)
    || manifest.payload_format !== "POSTGRES_ROW_NDJSON_V2"
  ) {
    throw new Error("RESTORE_ARCHIVE_MANIFEST_SCOPE_MISMATCH");
  }

  const { data: blob, error: downloadError } = await supabase.storage
    .from(BUCKET)
    .download(String(manifest.object_path));
  if (downloadError || !blob) {
    throw new Error("RESTORE_DOWNLOAD_FAILED: " + (downloadError?.message ?? "no object"));
  }
  const compressed = new Uint8Array(await blob.arrayBuffer());
  if (
    await sha256(compressed) !== manifest.compressed_sha256
    || compressed.byteLength !== Number(manifest.compressed_bytes)
  ) {
    throw new Error("RESTORE_COMPRESSED_SHA256_MISMATCH");
  }

  const raw = await gunzip(compressed);
  if (
    raw.byteLength > MAX_RAW_PAYLOAD_BYTES
    || await sha256(raw) !== manifest.raw_sha256
    || raw.byteLength !== Number(manifest.raw_bytes)
  ) {
    throw new Error("RESTORE_RAW_SHA256_MISMATCH");
  }

  const rawText = decodeUtf8(raw);
  const rows = splitNdjsonRows(rawText);
  const counts = countRowsByKind(rows);
  if (
    counts.factors !== Number(manifest.factor_row_count)
    || counts.ranks !== Number(manifest.rank_row_count)
  ) {
    throw new Error("RESTORE_ROW_KIND_COUNTS_MISMATCH");
  }

  // Single SQL transaction: verifies payload against manifest, refuses a
  // nonempty mismatched target, restores both tables and checks post-insert MD5.
  const { data, error } = await supabase.rpc(
    "luna_restore_monthly_factor_archive_ndjson_v2",
    {
      p_dataset_id: DATASET_ID,
      p_month_end: monthEnd,
      p_rows_ndjson: rawText,
    },
  );
  if (error) throw new Error("ATOMIC_POSTGRES_RESTORE_FAILED: " + error.message);
  return {
    month_end: monthEnd,
    restored: data,
    compressed_sha256: manifest.compressed_sha256,
    raw_sha256: manifest.raw_sha256,
  };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return json({ ok: true });
  if (req.method !== "POST") return json({ ok: false, error: "POST_REQUIRED" }, 405);
  if (!SERVICE_KEY) return json({ ok: false, error: "SERVICE_ROLE_KEY_MISSING" }, 500);
  if (!(await authorize(req))) return json({ ok: false, error: "UNAUTHORIZED_SCHEDULER" }, 401);

  try {
    const body = await req.json().catch(() => ({}));
    const action = String(body?.action ?? "");

    if (action === "list_months") {
      const { data, error } = await supabase.rpc("luna_list_monthly_factor_archive_months_v2", {
        p_dataset_id: DATASET_ID,
        p_before: CUTOFF,
      });
      if (error) throw new Error("LIST_MONTHS_FAILED: " + error.message);
      return json({ ok: true, cutoff: CUTOFF, months: data ?? [] });
    }

    if (action === "archive_month") {
      const monthEnd = validateMonth(body?.month_end);
      return json({ ok: true, result: await archiveMonth(monthEnd) });
    }

    if (action === "restore_month") {
      if (body?.confirm_restore !== true) {
        return json({ ok: false, error: "CONFIRM_RESTORE_REQUIRED" }, 400);
      }
      const monthEnd = validateMonth(body?.month_end);
      return json({ ok: true, result: await restoreMonth(monthEnd) });
    }

    return json({
      ok: false,
      error: "UNKNOWN_ACTION",
      supported_actions: ["list_months", "archive_month", "restore_month"],
      prune_available: false,
    }, 400);
  } catch (error) {
    return json({
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      live_database_changed: false,
      paper_orders_created: false,
      live_orders_created: false,
    }, 500);
  }
});
