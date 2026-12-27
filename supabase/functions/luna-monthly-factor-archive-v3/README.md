# LUNA monthly-factor archive v3 (Draft)

This worker is a separate, versioned archive path. It does not replace the active
`luna-monthly-factor-archive` v2 function, overwrite v1 archive objects, or prune data.

## Why v3 exists

The v2 worker reads Postgres JSONB row objects into JavaScript and serializes them
again to NDJSON. Its SHA-256 readback verifies that the uploaded object is unchanged
after upload, but its `VERIFIED` manifest does not independently prove that the
serialized payload reconstructs to the source rows' PostgreSQL signatures.

For January 2026, live source row counts still match the v1 manifest, but both the
factor and rank source MD5 signatures differ. The exact historical cause is not yet
proven. The existing v1 archive and manifests are retained unchanged.

## v3 integrity model

1. SQL exports each typed row as PostgreSQL-generated NDJSON text.
2. The Edge Function concatenates the page strings without parsing or re-stringifying
   nested row values.
3. The worker uploads to a separate `luna-monthly-research-factors-v3/` object path,
   downloads the object, and checks compressed/raw SHA-256 plus byte-for-byte readback.
4. A PostgreSQL validator parses the readback NDJSON into the actual factor/rank table
   types and recomputes the same row counts and MD5 signatures used by the source tables.
   Manifest creation is serialized by a per-dataset/month transaction advisory lock;
   retries can reuse an existing unmanifested object only when its SHA-256 and byte count
   exactly match the newly generated payload.
5. A v2 manifest is marked `VERIFIED` only after that PostgreSQL payload signature
   matches either the current source tables (first archive) or the existing v2 manifest
   (revalidation).
6. Restore runs as a single PostgreSQL transaction. It accepts only an empty target or
   an already-identical target, inserts typed records inside Postgres, and checks the
   final source signatures before commit. The existing research-storage governor remains
   in force: restore can be rejected while database usage is above the research-write
   stop threshold. v3 does not bypass the governor.

## Supported actions

- `list_months`
- `archive_month`
- `restore_month` (requires `confirm_restore: true`)

**Pruning is intentionally not implemented in v3.** A separate retention change must
first verify storage object availability, the v2 payload signature and active evaluator
dependencies. January's older v1 checksum mismatch must not be bypassed.

## Safety boundary

- Draft only: no Supabase migration has been applied and no Edge Function has been deployed.
- Existing v1 archive objects and manifests are not modified.
- No Raw Historical Prices, Orders, Fills, Ledger, Portfolio or paper runtime tables
  are written by the migration or v3 worker.
- No strategy, signal, Tick/Book execution gate, or broker setting is changed.
- The worker uses the existing private `luna-derived-archive` bucket and the existing
  scheduler-token validation path; it introduces no new paid service.
- Semantic validation is limited to raw NDJSON payloads up to 32 MiB to stay below the
  RPC request budget; compressed Storage objects remain capped at 50 MiB.
