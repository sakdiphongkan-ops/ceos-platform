/// <reference lib="deno.ns" />
import { createClient } from "npm:@supabase/supabase-js@2";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
}

function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  for (let i = 0; i < left.byteLength; i++) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

async function sha256(bytes: Uint8Array): Promise<string> {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  const digest = await crypto.subtle.digest("SHA-256", buffer);
  return toHex(new Uint8Array(digest));
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text();
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new Error(`WORKER_RETURNED_NON_JSON_HTTP_${response.status}: ${text.slice(0, 400)}`);
  }
}

const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const schedulerToken = Deno.env.get("LUNA_SCHEDULER_TOKEN") ?? "";
const workerUrl = Deno.env.get("LUNA_WORKER_URL") ?? "";

assert(supabaseUrl.length > 0, "SUPABASE_URL is required");
assert(serviceRoleKey.length > 0, "SUPABASE_SERVICE_ROLE_KEY is required");
assert(schedulerToken.length > 0, "LUNA_SCHEDULER_TOKEN is required");
assert(workerUrl.startsWith("http://127.0.0.1:"), "WORKER_URL must target the isolated local stack");

const admin = createClient(supabaseUrl, serviceRoleKey, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const datasetId = "1af83c59-a56f-461f-b03e-f3d04e67e384";
const monthEnd = "2026-02-01";
const bucket = "luna-derived-archive";
const objectPath = `luna-monthly-research-factors-v3/${datasetId}/${monthEnd}.ndjson.gz`;

async function invokeWorker(
  body: Record<string, unknown>,
  includeSchedulerToken = true,
): Promise<Response> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "apikey": serviceRoleKey,
    "authorization": `Bearer ${serviceRoleKey}`,
  };
  if (includeSchedulerToken) headers["x-luna-scheduler"] = schedulerToken;
  return await fetch(workerUrl, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

Deno.test("Archive v3 Edge Function: archive, private Storage, semantic verify, restore, and idempotency", async () => {
  let bucketAvailable = false;
  let objectUploaded = false;

  try {
    // The function's scheduler-token check is the application-level auth boundary.
    const unauthorized = await invokeWorker({ action: "list_months" }, false);
    const unauthorizedBody = await readJson(unauthorized);
    assert(unauthorized.status === 401, "MISSING_SCHEDULER_TOKEN_MUST_RETURN_401");
    assert(unauthorizedBody.error === "UNAUTHORIZED_SCHEDULER", "SCHEDULER_AUTH_ERROR_MISMATCH");

    const listedBeforeArchive = await invokeWorker({ action: "list_months" });
    const listedBeforeArchiveBody = await readJson(listedBeforeArchive);
    assert(
      listedBeforeArchive.status === 200 && listedBeforeArchiveBody.ok === true,
      "LIST_MONTHS_BEFORE_ARCHIVE_FAILED",
    );
    const monthsBeforeArchive = Array.isArray(listedBeforeArchiveBody.months)
      ? listedBeforeArchiveBody.months
      : [];
    assert(
      !monthsBeforeArchive.some((item) => (item as Record<string, unknown>).month_end === monthEnd),
      "UNARCHIVED_MONTH_SHOULD_NOT_APPEAR_IN_MANIFEST_LIST",
    );

    const archivedResponse = await invokeWorker({ action: "archive_month", month_end: monthEnd });
    const archivedBody = await readJson(archivedResponse);
    assert(
      archivedResponse.status === 200 && archivedBody.ok === true,
      `ARCHIVE_MONTH_FAILED: ${JSON.stringify(archivedBody)}`,
    );

    const archiveResult = archivedBody.result as Record<string, unknown>;
    assert(archiveResult.postgres_payload_verified === true, "POSTGRES_PAYLOAD_WAS_NOT_VERIFIED");
    assert(Number(archiveResult.factor_rows) === 1, "ARCHIVE_FACTOR_ROW_COUNT_MISMATCH");
    assert(Number(archiveResult.rank_rows) === 1, "ARCHIVE_RANK_ROW_COUNT_MISMATCH");
    assert(archiveResult.object_path === objectPath, "ARCHIVE_OBJECT_PATH_MISMATCH");

    const listedAfterArchive = await invokeWorker({ action: "list_months" });
    const listedAfterArchiveBody = await readJson(listedAfterArchive);
    assert(
      listedAfterArchive.status === 200 && listedAfterArchiveBody.ok === true,
      "LIST_MONTHS_AFTER_ARCHIVE_FAILED",
    );
    const monthsAfterArchive = Array.isArray(listedAfterArchiveBody.months)
      ? listedAfterArchiveBody.months
      : [];
    assert(
      monthsAfterArchive.some((item) => (item as Record<string, unknown>).month_end === monthEnd),
      "VERIFIED_ARCHIVED_MONTH_NOT_VISIBLE_TO_WORKER",
    );

    const bucketInfo = await admin.storage.getBucket(bucket);
    assert(bucketInfo.error === null, "ARCHIVE_BUCKET_NOT_CREATED");
    assert(bucketInfo.data?.public === false, "ARCHIVE_BUCKET_MUST_BE_PRIVATE");
    bucketAvailable = true;

    const downloaded = await admin.storage.from(bucket).download(objectPath);
    assert(downloaded.error === null && downloaded.data !== null, "WORKER_ARCHIVE_OBJECT_MISSING");
    objectUploaded = true;
    const compressed = new Uint8Array(await downloaded.data.arrayBuffer());
    assert(
      await sha256(compressed) === archiveResult.compressed_sha256,
      "WORKER_STORAGE_READBACK_SHA256_MISMATCH",
    );

    const noConfirm = await invokeWorker({ action: "restore_month", month_end: monthEnd });
    const noConfirmBody = await readJson(noConfirm);
    assert(noConfirm.status === 400, "RESTORE_WITHOUT_CONFIRMATION_MUST_RETURN_400");
    assert(noConfirmBody.error === "CONFIRM_RESTORE_REQUIRED", "RESTORE_CONFIRMATION_GUARD_MISMATCH");

    const cleared = await admin.rpc("luna_test_clear_monthly_factor_archive_e2e", {
      p_dataset_id: datasetId,
      p_month_end: monthEnd,
    });
    assert(cleared.error === null, `SYNTHETIC_SOURCE_CLEAR_FAILED: ${cleared.error?.message ?? "unknown"}`);
    assert(Number(cleared.data?.deleted_factor_rows) === 1, "SYNTHETIC_FACTOR_ROW_NOT_CLEARED");
    assert(Number(cleared.data?.deleted_rank_rows) === 1, "SYNTHETIC_RANK_ROW_NOT_CLEARED");

    // Mirror the production storage-governor trigger: restore must fail atomically
    // while the research-write threshold is closed.
    const closeGovernor = await admin.rpc("luna_test_set_storage_research_stop_threshold_v1", {
      p_threshold_bytes: 1,
    });
    assert(closeGovernor.error === null, "STORAGE_GOVERNOR_CLOSE_FAILED");

    const blockedRestore = await invokeWorker({
      action: "restore_month",
      month_end: monthEnd,
      confirm_restore: true,
    });
    const blockedRestoreBody = await readJson(blockedRestore);
    assert(blockedRestore.status === 500, "RESTORE_MUST_BE_BLOCKED_WHEN_GOVERNOR_IS_CLOSED");
    assert(
      String(blockedRestoreBody.error ?? "").includes("LUNA_STORAGE_GOVERNOR_BLOCKED_RESEARCH_WRITE"),
      "STORAGE_GOVERNOR_BLOCK_ERROR_MISMATCH",
    );
    assert(blockedRestoreBody.live_database_changed === false, "BLOCKED_RESTORE_MUST_REPORT_NO_DATABASE_CHANGE");

    const afterBlockedRestore = await admin.rpc("luna_get_monthly_factor_archive_signature_v1", {
      p_dataset_id: datasetId,
      p_month_end: monthEnd,
    });
    assert(afterBlockedRestore.error === null, "POST_BLOCK_SIGNATURE_READ_FAILED");
    assert(Number(afterBlockedRestore.data?.factor_row_count) === 0, "BLOCKED_RESTORE_LEFT_FACTOR_ROWS");
    assert(Number(afterBlockedRestore.data?.rank_row_count) === 0, "BLOCKED_RESTORE_LEFT_RANK_ROWS");

    const openGovernor = await admin.rpc("luna_test_set_storage_research_stop_threshold_v1", {
      p_threshold_bytes: "9007199254740991",
    });
    assert(openGovernor.error === null, "STORAGE_GOVERNOR_OPEN_FAILED");

    const restoredResponse = await invokeWorker({
      action: "restore_month",
      month_end: monthEnd,
      confirm_restore: true,
    });
    const restoredBody = await readJson(restoredResponse);
    assert(
      restoredResponse.status === 200 && restoredBody.ok === true,
      `RESTORE_MONTH_FAILED: ${JSON.stringify(restoredBody)}`,
    );

    const restoreResult = restoredBody.result as Record<string, unknown>;
    const restorePayload = restoreResult.restored as Record<string, unknown>;
    assert(
      restorePayload.status === "RESTORED_AND_POSTCHECK_VERIFIED",
      "POSTGRES_ATOMIC_RESTORE_RESULT_MISMATCH",
    );

    const signature = await admin.rpc("luna_get_monthly_factor_archive_signature_v1", {
      p_dataset_id: datasetId,
      p_month_end: monthEnd,
    });
    assert(signature.error === null, "RESTORED_SOURCE_SIGNATURE_READ_FAILED");
    assert(Number(signature.data?.factor_row_count) === 1, "RESTORED_FACTOR_COUNT_MISMATCH");
    assert(Number(signature.data?.rank_row_count) === 1, "RESTORED_RANK_COUNT_MISMATCH");
    assert(
      signature.data?.factor_source_md5 === archiveResult.factor_source_md5,
      "RESTORED_FACTOR_MD5_MISMATCH",
    );
    assert(
      signature.data?.rank_source_md5 === archiveResult.rank_source_md5,
      "RESTORED_RANK_MD5_MISMATCH",
    );

    const repeatedRestore = await invokeWorker({
      action: "restore_month",
      month_end: monthEnd,
      confirm_restore: true,
    });
    const repeatedBody = await readJson(repeatedRestore);
    const repeatedResult = repeatedBody.result as Record<string, unknown>;
    const repeatedPayload = repeatedResult.restored as Record<string, unknown>;
    assert(repeatedRestore.status === 200, "SECOND_RESTORE_REQUEST_FAILED");
    assert(
      repeatedPayload.status === "ALREADY_RESTORED_EXACTLY",
      "RESTORE_IDEMPOTENCY_GUARD_FAILED",
    );

    const repeatedArchive = await invokeWorker({ action: "archive_month", month_end: monthEnd });
    const repeatedArchiveBody = await readJson(repeatedArchive);
    assert(repeatedArchive.status === 200, "REPEATED_ARCHIVE_REQUEST_FAILED");
    const repeatedArchiveResult = repeatedArchiveBody.result as Record<string, unknown>;
    assert(
      repeatedArchiveResult.status === "ALREADY_ARCHIVED_AND_SEMANTICALLY_REVALIDATED",
      "ARCHIVE_IDEMPOTENT_REVALIDATION_FAILED",
    );
  } finally {
    if (objectUploaded) {
      const removed = await admin.storage.from(bucket).remove([objectPath]);
      assert(removed.error === null, `WORKER_E2E_OBJECT_CLEANUP_FAILED: ${removed.error?.message ?? "unknown"}`);
    }
    if (bucketAvailable) {
      const removed = await admin.storage.deleteBucket(bucket);
      assert(removed.error === null, `WORKER_E2E_BUCKET_CLEANUP_FAILED: ${removed.error?.message ?? "unknown"}`);
    }
  }
});
