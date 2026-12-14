/// <reference lib="deno.ns" />
import { createClient } from "npm:@supabase/supabase-js@2";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const owned = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(owned).set(bytes);
  return owned;
}

async function sha256(bytes: Uint8Array): Promise<string> {
  return toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", toArrayBuffer(bytes))));
}

async function gzip(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([toArrayBuffer(bytes)]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  for (let index = 0; index < left.byteLength; index++) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

const url = Deno.env.get("SUPABASE_URL") ?? "";
const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const anonKey = Deno.env.get("SUPABASE_ANON_KEY") ?? "";

assert(url.length > 0, "SUPABASE_URL is required");
assert(serviceRoleKey.length > 0, "SUPABASE_SERVICE_ROLE_KEY is required");
assert(anonKey.length > 0, "SUPABASE_ANON_KEY is required");

const admin = createClient(url, serviceRoleKey, {
  auth: { persistSession: false, autoRefreshToken: false },
});
const anonymous = createClient(url, anonKey, {
  auth: { persistSession: false, autoRefreshToken: false },
});

Deno.test("private Storage upload/readback, no-overwrite, and anonymous denial", async () => {
  const bucket = "luna-archive-v3-ci";
  const objectPath = "integration/archive-readback.ndjson.gz";
  const raw = new TextEncoder().encode(
    '{"table_kind":"FACTORS","row":{"symbol":"TEST","value":123.456789012345678901}}\n',
  );
  const compressed = await gzip(raw);
  const expectedSha = await sha256(compressed);
  let bucketCreated = false;

  const create = await admin.storage.createBucket(bucket, {
    public: false,
    fileSizeLimit: 1024 * 1024,
    allowedMimeTypes: ["application/gzip"],
  });
  assert(create.error === null, `PRIVATE_BUCKET_CREATE_FAILED: ${create.error?.message ?? "unknown"}`);
  bucketCreated = true;

  try {
    const bucketResult = await admin.storage.getBucket(bucket);
    assert(bucketResult.error === null, "PRIVATE_BUCKET_LOOKUP_FAILED");
    assert(bucketResult.data?.public === false, "ARCHIVE_BUCKET_MUST_BE_PRIVATE");

    const upload = await admin.storage.from(bucket).upload(
      objectPath,
      new Blob([toArrayBuffer(compressed)], { type: "application/gzip" }),
      { upsert: false, contentType: "application/gzip", cacheControl: "0" },
    );
    assert(upload.error === null, `STORAGE_UPLOAD_FAILED: ${upload.error?.message ?? "unknown"}`);

    const duplicateUpload = await admin.storage.from(bucket).upload(
      objectPath,
      new Blob([toArrayBuffer(compressed)], { type: "application/gzip" }),
      { upsert: false, contentType: "application/gzip", cacheControl: "0" },
    );
    assert(duplicateUpload.error !== null, "UPSERT_FALSE_MUST_REJECT_EXISTING_OBJECT");

    const download = await admin.storage.from(bucket).download(objectPath);
    assert(download.error === null && download.data !== null, "SERVICE_ROLE_READBACK_FAILED");
    const readback = new Uint8Array(await download.data.arrayBuffer());
    assert(equalBytes(readback, compressed), "STORAGE_READBACK_BYTES_MISMATCH");
    assert(await sha256(readback) === expectedSha, "STORAGE_READBACK_SHA256_MISMATCH");

    const anonymousDownload = await anonymous.storage.from(bucket).download(objectPath);
    assert(
      anonymousDownload.error !== null,
      "PRIVATE_ARCHIVE_OBJECT_MUST_NOT_BE_READABLE_BY_ANONYMOUS_ROLE",
    );
  } finally {
    if (bucketCreated) {
      const removedObject = await admin.storage.from(bucket).remove([objectPath]);
      assert(removedObject.error === null, `CI_OBJECT_CLEANUP_FAILED: ${removedObject.error?.message ?? "unknown"}`);
      const removedBucket = await admin.storage.deleteBucket(bucket);
      assert(removedBucket.error === null, `CI_BUCKET_CLEANUP_FAILED: ${removedBucket.error?.message ?? "unknown"}`);
    }
  }
});
