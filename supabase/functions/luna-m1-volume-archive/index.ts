import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SECRET_KEYS = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}");
const SERVICE_KEY = SECRET_KEYS["default"] ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const BUCKET = "luna-derived-archive";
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
  const compressed = await new Response(
    new Blob([raw]).stream().pipeThrough(new CompressionStream("gzip")),
  ).arrayBuffer();
  return new Uint8Array(compressed);
}

async function gunzip(compressed: Uint8Array): Promise<Uint8Array> {
  const raw = await new Response(
    new Blob([compressed]).stream().pipeThrough(new DecompressionStream("gzip")),
  ).arrayBuffer();
  return new Uint8Array(raw);
}

function decodeUtf8(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

function validateDate(value: unknown): string {
  const date = String(value ?? "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error("INVALID_SESSION_DATE");
  const parsed = new Date(date + "T00:00:00Z");
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    throw new Error("INVALID_SESSION_DATE");
  }
  return date;
}

async function fetchDayRows(sessionDate: string): Promise<{ rowCount: number; raw: Uint8Array }> {
  let afterSymbol: string | null = null;
  let afterBarStart: string | null = null;
  const pageTexts: string[] = [];
  let rowCount = 0;
  let pages = 0;

  while (true) {
    if (pages >= 250) throw new Error("ARCHIVE_PAGE_LIMIT_EXCEEDED");
    const { data, error } = await supabase.rpc("luna_export_m1_volume_bars_page_v1", {
      p_session_date: sessionDate,
      p_after_symbol: afterSymbol,
      p_after_bar_start_utc: afterBarStart,
      p_limit: PAGE_SIZE,
    });
    if (error) throw new Error("ARCHIVE_PAGE_READ_FAILED: " + error.message);

    const page = (data ?? {}) as {
      rows_ndjson?: string;
      row_count?: number;
      next_symbol?: string | null;
      next_bar_start_utc?: string | null;
      done?: boolean;
    };
    const pageText = typeof page.rows_ndjson === "string" ? page.rows_ndjson : "";
    const pageCount = Number(page.row_count ?? 0);
    if (pageCount === 0) {
      if (pageText.length > 0) throw new Error("ARCHIVE_PAGE_COUNT_TEXT_MISMATCH");
      break;
    }
    const actualLines = pageText.split("\n").filter((line) => line.length > 0);
    if (actualLines.length !== pageCount) throw new Error("ARCHIVE_PAGE_NDJSON_ROW_COUNT_MISMATCH");
    pageTexts.push(pageText);
    rowCount += pageCount;
    pages++;

    if (page.done === true) break;
    if (!page.next_symbol || !page.next_bar_start_utc) {
      throw new Error("ARCHIVE_PAGE_CURSOR_MISSING");
    }
    afterSymbol = page.next_symbol;
    afterBarStart = page.next_bar_start_utc;
  }

  if (rowCount === 0) throw new Error("NO_ROWS_FOR_SESSION_DATE");
  // PostgreSQL generated each line as to_jsonb(row)::text, preserving exact numeric lexemes.
  const raw = new TextEncoder().encode(pageTexts.join("\n") + "\n");
  return { rowCount, raw };
}

async function archiveDay(sessionDate: string) {
  await ensurePrivateBucket();
  const { raw } = await fetchDayRows(sessionDate);
  const compressed = await gzip(raw);
  if (compressed.byteLength > MAX_FILE_BYTES) throw new Error("ARCHIVE_FILE_EXCEEDS_50MB_LIMIT");

  const rawSha = await sha256(raw);
  const compressedSha = await sha256(compressed);
  const path = "luna-toptrader-m1-volume-bars/" + sessionDate + ".ndjson.gz";

  const upload = await supabase.storage.from(BUCKET).upload(
    path,
    new Blob([compressed], { type: "application/gzip" }),
    { upsert: true, contentType: "application/gzip", cacheControl: "0" },
  );
  if (upload.error) throw new Error("ARCHIVE_UPLOAD_FAILED: " + upload.error.message);

  const downloaded = await supabase.storage.from(BUCKET).download(path);
  if (downloaded.error || !downloaded.data) {
    throw new Error("ARCHIVE_READBACK_FAILED: " + (downloaded.error?.message ?? "no object"));
  }

  const readbackCompressed = new Uint8Array(await downloaded.data.arrayBuffer());
  const readbackCompressedSha = await sha256(readbackCompressed);
  if (readbackCompressedSha !== compressedSha) throw new Error("ARCHIVE_COMPRESSED_SHA256_MISMATCH");

  const readbackRaw = await gunzip(readbackCompressed);
  const readbackRawSha = await sha256(readbackRaw);
  if (readbackRawSha !== rawSha) throw new Error("ARCHIVE_RAW_SHA256_MISMATCH");

  const readbackText = decodeUtf8(readbackRaw);
  const readbackRows = readbackText.split("\n").filter((line) => line.length > 0);
  if (readbackRows.length !== rawTextRowCount(raw)) throw new Error("ARCHIVE_READBACK_ROW_COUNT_MISMATCH");

  // Parse every line before committing the manifest. This verifies the payload
  // is structurally restorable, not merely byte-identical.
  for (const line of readbackRows) JSON.parse(line);

  const { data: manifest, error: manifestError } = await supabase.rpc(
    "luna_record_m1_volume_archive_manifest_v1",
    {
      p_session_date: sessionDate,
      p_bucket_id: BUCKET,
      p_object_path: path,
      p_row_count: readbackRows.length,
      p_raw_bytes: readbackRaw.byteLength,
      p_compressed_bytes: readbackCompressed.byteLength,
      p_raw_sha256: rawSha,
      p_compressed_sha256: compressedSha,
    },
  );
  if (manifestError) throw new Error("ARCHIVE_MANIFEST_WRITE_FAILED: " + manifestError.message);

  return {
    session_date: sessionDate,
    row_count: readbackRows.length,
    raw_bytes: readbackRaw.byteLength,
    compressed_bytes: readbackCompressed.byteLength,
    raw_sha256: rawSha,
    compressed_sha256: compressedSha,
    object_path: path,
    readback_verified: true,
    manifest,
  };
}

function rawTextRowCount(raw: Uint8Array): number {
  const text = decodeUtf8(raw);
  return text.split("\n").filter((line) => line.length > 0).length;
}

async function restoreDay(sessionDate: string) {
  const { data: manifest, error: manifestError } = await supabase.rpc(
    "luna_get_m1_volume_archive_manifest_v1",
    { p_session_date: sessionDate },
  );
  if (manifestError || !manifest || manifest.status !== "VERIFIED") {
    throw new Error("VERIFIED_ARCHIVE_MANIFEST_REQUIRED");
  }

  const { data: blob, error: downloadError } = await supabase.storage
    .from(String(manifest.bucket_id))
    .download(String(manifest.object_path));
  if (downloadError || !blob) throw new Error("RESTORE_DOWNLOAD_FAILED: " + (downloadError?.message ?? "no object"));

  const compressed = new Uint8Array(await blob.arrayBuffer());
  if (await sha256(compressed) !== manifest.compressed_sha256) throw new Error("RESTORE_COMPRESSED_SHA256_MISMATCH");

  const raw = await gunzip(compressed);
  if (await sha256(raw) !== manifest.raw_sha256) throw new Error("RESTORE_RAW_SHA256_MISMATCH");
  if (raw.byteLength !== Number(manifest.raw_bytes)) throw new Error("RESTORE_RAW_SIZE_MISMATCH");

  const lines = decodeUtf8(raw).split("\n").filter((line) => line.length > 0);
  if (lines.length !== Number(manifest.row_count)) throw new Error("RESTORE_ROW_COUNT_MISMATCH");

  let restored = 0;
  for (let i = 0; i < lines.length; i += 500) {
    const batch = lines.slice(i, i + 500).map((line) => {
      const row = JSON.parse(line) as Record<string, unknown>;
      // session_date is a GENERATED ALWAYS column derived from bar_start_utc
      // in Asia/Bangkok; leave it out so PostgreSQL recalculates it on restore.
      delete row.session_date;
      return row;
    });
    const { error } = await supabase.from("luna_toptrader_m1_volume_bars").upsert(
      batch,
      { onConflict: "symbol,bar_start_utc" },
    );
    if (error) throw new Error("RESTORE_UPSERT_FAILED: " + error.message);
    restored += batch.length;
  }

  const { count, error: verifyError } = await supabase
    .from("luna_toptrader_m1_volume_bars")
    .select("symbol", { count: "exact", head: true })
    .eq("session_date", sessionDate);
  if (verifyError || count !== lines.length) throw new Error("RESTORE_DATABASE_ROW_COUNT_MISMATCH");

  return { session_date: sessionDate, restored_rows: restored, verified: true };
}


const ARCHIVE_BATCH_V2 = "M1_VOLUME_BARS_STALE_V2_20261202";

async function getSourceSignatureV2(sessionDate: string) {
  const { data, error } = await supabase.rpc("luna_get_m1_volume_archive_source_signature_v2", {
    p_session_date: sessionDate,
  });
  if (error || !data) throw new Error("SOURCE_SIGNATURE_READ_FAILED: " + (error?.message ?? "no data"));
  return data as { session_date: string; row_count: number; source_md5: string };
}

async function archiveDayV2(sessionDate: string) {
  await ensurePrivateBucket();

  // A VERIFIED manifest/object pair is immutable. Never replace its object,
  // even when the source row count happens to remain unchanged after corrections.
  const { data: existingManifest, error: existingManifestError } = await supabase.rpc(
    "luna_get_m1_volume_archive_manifest_v2",
    { p_archive_batch: ARCHIVE_BATCH_V2, p_session_date: sessionDate },
  );
  if (existingManifestError) {
    throw new Error("EXISTING_MANIFEST_READ_FAILED: " + existingManifestError.message);
  }

  const before = await getSourceSignatureV2(sessionDate);
  if (existingManifest?.status === "VERIFIED") {
    const sourceIsAbsent = Number(before.row_count) === 0;
    const sourceStillMatches =
      Number(before.row_count) === Number(existingManifest.row_count) &&
      before.source_md5 === existingManifest.source_md5;

    if (!sourceIsAbsent && !sourceStillMatches) {
      throw new Error(
        "VERIFIED_ARCHIVE_IMMUTABLE_SOURCE_CHANGED: refusing to overwrite the existing archive",
      );
    }

    // A VERIFIED manifest is only a historical statement. Re-download and
    // re-hash the object now before claiming current readback verification.
    const objectVerification = await verifyAllArchiveObjectsV2();
    const verifiedDay = objectVerification.verified_days.find(
      (item) => item.session_date === sessionDate,
    );
    if (!verifiedDay) {
      throw new Error("EXISTING_VERIFIED_ARCHIVE_OBJECT_NOT_READ_BACK:" + sessionDate);
    }

    return {
      archive_batch: ARCHIVE_BATCH_V2,
      session_date: sessionDate,
      row_count: Number(existingManifest.row_count),
      source_md5: existingManifest.source_md5,
      raw_sha256: existingManifest.raw_sha256,
      compressed_sha256: existingManifest.compressed_sha256,
      object_path: existingManifest.object_path,
      readback_verified: true,
      readback_verified_at: new Date().toISOString(),
      verified_manifests_read_back: objectVerification.manifests_verified,
      already_verified: true,
      source_present: !sourceIsAbsent,
      manifest: existingManifest,
    };
  }

  if (existingManifest && Object.keys(existingManifest).length > 0) {
    throw new Error("NON_VERIFIED_MANIFEST_EXISTS: refusing to replace an existing archive record");
  }
  if (Number(before.row_count) <= 0) throw new Error("NO_ROWS_FOR_SESSION_DATE");

  const { raw, rowCount } = await fetchDayRows(sessionDate);
  if (rowCount !== Number(before.row_count)) throw new Error("ARCHIVE_EXPORT_SOURCE_ROW_COUNT_MISMATCH");

  const rawText = decodeUtf8(raw);
  const { data: payloadValidation, error: payloadValidationError } = await supabase.rpc(
    "luna_validate_m1_volume_archive_payload_v2",
    { p_archive_batch: ARCHIVE_BATCH_V2, p_session_date: sessionDate, p_rows_ndjson: rawText },
  );
  if (payloadValidationError || !payloadValidation?.ok) {
    throw new Error("ARCHIVE_EXACT_PAYLOAD_VALIDATION_FAILED: " + (payloadValidationError?.message ?? "signature mismatch"));
  }
  if (
    Number(payloadValidation.row_count) !== rowCount ||
    payloadValidation.payload_md5 !== before.source_md5
  ) {
    throw new Error("ARCHIVE_EXPORTED_NUMERIC_PAYLOAD_DOES_NOT_MATCH_SOURCE_MD5");
  }

  const compressed = await gzip(raw);
  if (compressed.byteLength > MAX_FILE_BYTES) throw new Error("ARCHIVE_FILE_EXCEEDS_50MB_LIMIT");

  const rawSha = await sha256(raw);
  const compressedSha = await sha256(compressed);
  // Content-addressed paths preserve any prior object. A new source version
  // produces a new path; it never overwrites an older archived payload.
  const objectPath =
    "luna-toptrader-m1-volume-bars-v2/" + sessionDate + "-" + rawSha + ".ndjson.gz";

  const upload = await supabase.storage.from(BUCKET).upload(
    objectPath,
    new Blob([compressed], { type: "application/gzip" }),
    { upsert: false, contentType: "application/gzip", cacheControl: "0" },
  );
  if (upload.error) {
    // An identical content-addressed object may have been uploaded by an
    // interrupted earlier attempt. Accept it only after verifying its bytes.
    const prior = await supabase.storage.from(BUCKET).download(objectPath);
    if (prior.error || !prior.data) {
      throw new Error("ARCHIVE_UPLOAD_FAILED_WITHOUT_READBACK: " + upload.error.message);
    }
    const priorBytes = new Uint8Array(await prior.data.arrayBuffer());
    if (await sha256(priorBytes) !== compressedSha) {
      throw new Error("ARCHIVE_OBJECT_PATH_CONFLICT: refusing to overwrite existing object");
    }
  }

  const downloaded = await supabase.storage.from(BUCKET).download(objectPath);
  if (downloaded.error || !downloaded.data) {
    throw new Error("ARCHIVE_READBACK_FAILED: " + (downloaded.error?.message ?? "no object"));
  }
  const readbackCompressed = new Uint8Array(await downloaded.data.arrayBuffer());
  if (await sha256(readbackCompressed) !== compressedSha) {
    throw new Error("ARCHIVE_COMPRESSED_SHA256_MISMATCH");
  }

  const readbackRaw = await gunzip(readbackCompressed);
  if (await sha256(readbackRaw) !== rawSha) throw new Error("ARCHIVE_RAW_SHA256_MISMATCH");

  const lines = decodeUtf8(readbackRaw).split("\n").filter((line) => line.length > 0);
  if (lines.length !== Number(before.row_count)) throw new Error("ARCHIVE_READBACK_ROW_COUNT_MISMATCH");
  for (const line of lines) JSON.parse(line);

  const after = await getSourceSignatureV2(sessionDate);
  if (Number(after.row_count) !== Number(before.row_count) || after.source_md5 !== before.source_md5) {
    throw new Error("SOURCE_CHANGED_DURING_ARCHIVE; immutable object retained but manifest not committed");
  }

  const { data: manifest, error: manifestError } = await supabase.rpc(
    "luna_record_m1_volume_archive_manifest_v2",
    {
      p_archive_batch: ARCHIVE_BATCH_V2,
      p_session_date: sessionDate,
      p_bucket_id: BUCKET,
      p_object_path: objectPath,
      p_row_count: lines.length,
      p_raw_bytes: readbackRaw.byteLength,
      p_compressed_bytes: readbackCompressed.byteLength,
      p_source_md5: before.source_md5,
      p_raw_sha256: rawSha,
      p_compressed_sha256: compressedSha,
    },
  );
  if (manifestError) throw new Error("ARCHIVE_MANIFEST_WRITE_FAILED: " + manifestError.message);

  return {
    archive_batch: ARCHIVE_BATCH_V2,
    session_date: sessionDate,
    row_count: lines.length,
    raw_bytes: readbackRaw.byteLength,
    compressed_bytes: readbackCompressed.byteLength,
    source_md5: before.source_md5,
    raw_sha256: rawSha,
    compressed_sha256: compressedSha,
    object_path: objectPath,
    readback_verified: true,
    manifest,
  };
}

async function restoreDayV2(sessionDate: string) {
  const { data: manifest, error: manifestError } = await supabase.rpc(
    "luna_get_m1_volume_archive_manifest_v2",
    { p_archive_batch: ARCHIVE_BATCH_V2, p_session_date: sessionDate },
  );
  if (manifestError || !manifest || manifest.status !== "VERIFIED") {
    throw new Error("VERIFIED_V2_ARCHIVE_MANIFEST_REQUIRED");
  }

  const { data: blob, error: downloadError } = await supabase.storage
    .from(String(manifest.bucket_id))
    .download(String(manifest.object_path));
  if (downloadError || !blob) throw new Error("RESTORE_DOWNLOAD_FAILED: " + (downloadError?.message ?? "no object"));

  const compressed = new Uint8Array(await blob.arrayBuffer());
  if (compressed.byteLength !== Number(manifest.compressed_bytes)) throw new Error("RESTORE_COMPRESSED_SIZE_MISMATCH");
  if (await sha256(compressed) !== manifest.compressed_sha256) throw new Error("RESTORE_COMPRESSED_SHA256_MISMATCH");

  const raw = await gunzip(compressed);
  if (await sha256(raw) !== manifest.raw_sha256) throw new Error("RESTORE_RAW_SHA256_MISMATCH");
  if (raw.byteLength !== Number(manifest.raw_bytes)) throw new Error("RESTORE_RAW_SIZE_MISMATCH");

  const rawText = decodeUtf8(raw);
  const lines = rawText.split("\n").filter((line) => line.length > 0);
  if (lines.length !== Number(manifest.row_count)) throw new Error("RESTORE_ROW_COUNT_MISMATCH");

  const { data: payloadValidation, error: payloadValidationError } = await supabase.rpc(
    "luna_validate_m1_volume_archive_payload_v2",
    {
      p_archive_batch: ARCHIVE_BATCH_V2,
      p_session_date: sessionDate,
      p_rows_ndjson: rawText,
    },
  );
  if (payloadValidationError || !payloadValidation?.ok) {
    throw new Error("RESTORE_EXACT_PAYLOAD_VALIDATION_FAILED: " + (payloadValidationError?.message ?? "signature mismatch"));
  }
  if (
    Number(payloadValidation.row_count) !== Number(manifest.row_count) ||
    payloadValidation.payload_md5 !== manifest.source_md5
  ) {
    throw new Error("RESTORE_PAYLOAD_DOES_NOT_MATCH_VERIFIED_SOURCE_SIGNATURE");
  }

  // One RPC performs the target check, table lock, typed conversion, insert and
  // post-insert source-signature verification inside a single transaction.
  const { data: restoreResult, error: restoreError } = await supabase.rpc(
    "luna_restore_m1_volume_archive_rows_v2",
    {
      p_archive_batch: ARCHIVE_BATCH_V2,
      p_session_date: sessionDate,
      p_rows_ndjson: rawText,
    },
  );
  if (restoreError || !restoreResult?.ok) {
    throw new Error("ATOMIC_RESTORE_FAILED: " + (restoreError?.message ?? restoreResult?.status ?? "no result"));
  }

  return {
    session_date: sessionDate,
    restored_rows: Number(restoreResult.restored_rows ?? 0),
    verified: true,
    status: restoreResult.status,
    source_md5: restoreResult.source_md5,
  };
}

async function verifyAllArchiveObjectsV2() {
  const { data, error } = await supabase.rpc(
    "luna_list_verified_m1_volume_archive_manifests_v2",
    { p_archive_batch: ARCHIVE_BATCH_V2 },
  );
  if (error) throw new Error("LIST_VERIFIED_ARCHIVE_MANIFESTS_FAILED: " + error.message);
  const manifests = Array.isArray(data) ? data : [];
  if (manifests.length === 0) throw new Error("NO_VERIFIED_ARCHIVE_OBJECTS_TO_CHECK");

  const verified: Array<{ session_date: string; row_count: number; compressed_bytes: number }> = [];
  for (const manifest of manifests) {
    if (manifest.status !== "VERIFIED") throw new Error("NON_VERIFIED_ARCHIVE_MANIFEST_ENCOUNTERED");

    const { data: blob, error: downloadError } = await supabase.storage
      .from(String(manifest.bucket_id))
      .download(String(manifest.object_path));
    if (downloadError || !blob) {
      throw new Error("PRUNE_ARCHIVE_OBJECT_DOWNLOAD_FAILED:" + manifest.session_date + ":" + (downloadError?.message ?? "missing object"));
    }

    const compressed = new Uint8Array(await blob.arrayBuffer());
    if (compressed.byteLength !== Number(manifest.compressed_bytes)) {
      throw new Error("PRUNE_ARCHIVE_OBJECT_COMPRESSED_SIZE_MISMATCH:" + manifest.session_date);
    }
    if (await sha256(compressed) !== manifest.compressed_sha256) {
      throw new Error("PRUNE_ARCHIVE_OBJECT_COMPRESSED_SHA256_MISMATCH:" + manifest.session_date);
    }

    const raw = await gunzip(compressed);
    if (raw.byteLength !== Number(manifest.raw_bytes)) {
      throw new Error("PRUNE_ARCHIVE_OBJECT_RAW_SIZE_MISMATCH:" + manifest.session_date);
    }
    if (await sha256(raw) !== manifest.raw_sha256) {
      throw new Error("PRUNE_ARCHIVE_OBJECT_RAW_SHA256_MISMATCH:" + manifest.session_date);
    }

    const rawText = decodeUtf8(raw);
    const lineCount = rawText.split("\n").filter((line) => line.length > 0).length;
    if (lineCount !== Number(manifest.row_count)) {
      throw new Error("PRUNE_ARCHIVE_OBJECT_ROW_COUNT_MISMATCH:" + manifest.session_date);
    }

    const { data: validation, error: validationError } = await supabase.rpc(
      "luna_validate_m1_volume_archive_payload_v2",
      {
        p_archive_batch: ARCHIVE_BATCH_V2,
        p_session_date: String(manifest.session_date),
        p_rows_ndjson: rawText,
      },
    );
    if (validationError || !validation?.ok) {
      throw new Error("PRUNE_ARCHIVE_OBJECT_SOURCE_SIGNATURE_MISMATCH:" + manifest.session_date + ":" + (validationError?.message ?? "validation failed"));
    }
    if (
      Number(validation.row_count) !== Number(manifest.row_count) ||
      validation.payload_md5 !== manifest.source_md5
    ) {
      throw new Error("PRUNE_ARCHIVE_OBJECT_PAYLOAD_NOT_BOUND_TO_MANIFEST:" + manifest.session_date);
    }

    const { error: receiptError } = await supabase.rpc(
      "luna_record_m1_volume_archive_object_verification_v2",
      {
        p_archive_batch: ARCHIVE_BATCH_V2,
        p_session_date: manifest.session_date,
        p_object_path: manifest.object_path,
        p_row_count: manifest.row_count,
        p_raw_bytes: manifest.raw_bytes,
        p_compressed_bytes: manifest.compressed_bytes,
        p_source_md5: manifest.source_md5,
        p_raw_sha256: manifest.raw_sha256,
        p_compressed_sha256: manifest.compressed_sha256,
      },
    );
    if (receiptError) {
      throw new Error("PRUNE_OBJECT_VERIFICATION_RECEIPT_FAILED:" + manifest.session_date + ":" + receiptError.message);
    }

    verified.push({
      session_date: String(manifest.session_date),
      row_count: Number(manifest.row_count),
      compressed_bytes: Number(manifest.compressed_bytes),
    });
  }

  return {
    archive_batch: ARCHIVE_BATCH_V2,
    manifests_verified: verified.length,
    total_rows: verified.reduce((sum, item) => sum + item.row_count, 0),
    compressed_bytes: verified.reduce((sum, item) => sum + item.compressed_bytes, 0),
    verified_days: verified,
  };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return json({ ok: true });
  if (req.method !== "POST") return json({ ok: false, error: "POST_REQUIRED" }, 405);
  if (!SERVICE_KEY) return json({ ok: false, error: "SERVICE_ROLE_KEY_MISSING" }, 500);
  if (!(await authorize(req))) return json({ ok: false, error: "UNAUTHORIZED_SCHEDULER" }, 401);

  try {
    const body = await req.json();
    const action = String(body?.action ?? "");

    if (action === "list_days_v2") {
      const { data, error } = await supabase.rpc("luna_list_m1_volume_archive_days_v2");
      if (error) throw new Error("LIST_DAYS_V2_FAILED: " + error.message);
      return json({ ok: true, archive_batch: ARCHIVE_BATCH_V2, session_days: data ?? [] });
    }

    if (action === "archive_day_v2") {
      const sessionDate = validateDate(body?.session_date);
      return json({ ok: true, result: await archiveDayV2(sessionDate) });
    }

    if (action === "archive_all_v2") {
      await ensurePrivateBucket();
      const { data, error } = await supabase.rpc("luna_list_m1_volume_archive_days_v2");
      if (error) throw new Error("LIST_DAYS_V2_FAILED: " + error.message);
      const days = Array.isArray(data) ? data : [];
      const results = [];
      for (const day of days) results.push(await archiveDayV2(validateDate(day.session_date)));
      return json({ ok: true, archive_batch: ARCHIVE_BATCH_V2, archived_days: results.length, results });
    }

    if (action === "restore_day_v2") {
      if (body?.confirm_restore !== true) return json({ ok: false, error: "CONFIRM_RESTORE_REQUIRED" }, 400);
      const sessionDate = validateDate(body?.session_date);
      return json({ ok: true, result: await restoreDayV2(sessionDate) });
    }

    if (action === "prune_after_verified_archive_v2") {
      if (body?.confirm_prune !== true) return json({ ok: false, error: "CONFIRM_PRUNE_REQUIRED" }, 400);
      const objectVerification = await verifyAllArchiveObjectsV2();
      const { data, error } = await supabase.rpc("luna_prune_m1_volume_bars_after_verified_archive_v2");
      if (error) throw new Error("SAFE_V2_PRUNE_REFUSED: " + error.message);
      return json({ ok: true, object_verification: objectVerification, result: data });
    }

    if (action === "list_days") {
      const { data, error } = await supabase.rpc("luna_list_m1_volume_archive_days_v1");
      if (error) throw new Error("LIST_DAYS_FAILED: " + error.message);
      return json({ ok: true, session_days: data ?? [] });
    }

    if (action === "archive_day" || action === "archive_all") {
      return json({ ok: false, error: "LEGACY_V1_ARCHIVE_DISABLED_USE_V2" }, 410);
    }

    if (action === "restore_day") {
      return json({ ok: false, error: "LEGACY_V1_RESTORE_DISABLED_USE_V2" }, 410);
    }

    if (action === "prune_after_verified_archive") {
      return json({ ok: false, error: "LEGACY_V1_PRUNE_DISABLED_USE_V2" }, 410);
    }

    return json({ ok: false, error: "UNKNOWN_ACTION" }, 400);
  } catch (error) {
    return json({ ok: false, error: error instanceof Error ? error.message : String(error) }, 500);
  }
});
