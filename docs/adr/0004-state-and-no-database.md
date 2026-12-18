# ADR-0004: Zero-SQL `state.json`, Simple Dispatch Status & No Idle Polling

- **Status:** Accepted · **Date:** 2026-12-16 · **Review:** [Round 3 & Simplicity Pass](../reviews.md#round-3--zero-sql--minimal-injection-guard-2026-12-16)

## Decision

1. **No SQL database.** Harnesses own transcripts and history; `config.yaml`/`.env` own static config; per-call state stays in memory (fail closed on restart). Persist only recent/unresolved dispatches (~10–100 items) in **`data/state.json`** using atomic `write tmp → fsync fd → rename → fsync dir`.
2. **Four dispatch statuses:** `pending` (persisted before calling harness) → `sent` (receipt saved) | `failed` (clearly refused) | `unknown` (timeout or crash — never auto-retried; reconciled via `reconcile?` or shown to the owner).
3. **No idle polling, no `audit.jsonl`, no custom IPC.** Query harness status on demand, check open `sent`/`unknown` items from `state.json` asynchronously on call start (~2 s timeout, without delaying answer), and poll watched tasks every few seconds *only while a call is active* (buffering spoken announcements until the user is not speaking). Deduplicate `toolCallId` in memory plus a 10–15 s window on identical `(targetId, text)`. Emit redacted structured JSON logs to stdout (rotated by Docker/systemd). On config edits or credential rotation, restart the Gateway (`docker compose restart`).

## Invariants

- Hold a single-instance OS lock via `flock -n /data/orcaster.lock node dist/index.js` in the container entrypoint (Node has no built-in `fs.flock()`); serialize read-modify-write updates in process.
- Mount the **`data/` directory** in Docker (never a single file, since atomic `rename` fails across file bind mounts).
- Include `schemaVersion` and validate with Zod on startup; fail closed on corrupt or unexpectedly missing `state.json` (never silently start empty).
- Prune old `sent`/`failed` items, never `unknown` ones.
- Wait for `pending` persistence to finish **before** calling `harness.send()`. Note: SQLite cannot close the crash-after-harness-accept-before-receipt window either — both rely on honest `unknown` status and reconciliation.

## Verification & Revisit Trigger

- `R-01` (M3): kill Gateway before spawn, mid-dispatch, and while running; confirm zero task cancellation and zero silent duplicate dispatches.
- Move to built-in `node:sqlite` only if a second process must write state directly or a feature requires indexed queries over unbounded Gateway-owned history.
