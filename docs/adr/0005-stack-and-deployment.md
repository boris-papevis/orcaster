# ADR-0005: Single Node.js/TS Package, Minimal Dependencies & Docker Compose

- **Status:** Accepted (Updated 2026-12-19: Option A host-native Gateway) · **Date:** 2026-12-16 · **Review:** [Round 2 & Simplicity Pass](../reviews.md)

## Decision

Build Orcaster as **one TypeScript package** (`src/`, single `package.json` and `tsconfig.json` — no monorepo) targeting **Node.js 22+ LTS** with minimal runtime dependencies: **`ws`**, **`zod`**, and **`yaml`** (use built-in `fetch` for ARI REST and `node:http` for an optional localhost `/health` check — no Fastify). Run **Asterisk/PJSIP** in a pinned Docker container (`deploy/compose.yaml`, AMD64/ARM64) and run **Orcaster natively as an unprivileged host process** next to local desktop/host agent CLIs (Option A).

## Operational Rules

1. **Asterisk in Docker, Orcaster on host (Option A):** `deploy/compose.yaml` manages only the pinned Asterisk 22 LTS container on a dedicated bridge network (`orcaster-net`) with explicit host-bound port forwarding (`sip.bind_address` for SIP/RTP, `127.0.0.1` for ARI), read-only config and TLS key mounts, `cap_drop: [ALL]`, and `no-new-privileges:true`. Orcaster runs natively on the host (e.g., via `deploy/orcaster.service` using `flock` on Linux, or as a local user process on Windows/macOS) reaching Asterisk on `127.0.0.1:8088` and receiving `chan_websocket` media on `127.0.0.1:8766` via `ws://host.docker.internal:8766`. Containerizing Orcaster without also isolating the coding-agent harness adds configuration friction without isolating agent authority.
2. **Hardened subprocess wrapper (`src/exec.ts`):** Pinned absolute binary verified at startup, `execFile` (no shell), strict ID regex validation, stdin preferred (`--body-file -`), leading-dash guard on argv text flags (`V-04`), scrubbed minimal `env`, timeout, max stdout/stderr buffer, and per-host concurrency cap.
3. **Standard lifecycle:** Use `docker compose --env-file .env -f deploy/compose.yaml pull && docker compose --env-file .env -f deploy/compose.yaml up -d` for Asterisk upgrades (pinned image digest for rollback) — no custom upgrade/rollback CLI. Provide `orcaster init` (generates `.env` secrets if missing, validates TLS cert/key fail-closed when `sip.transport="tls"`, regenerates `deploy/asterisk/generated/*` with `0o640`/`0o644` permissions without overwriting existing secrets), `orcaster doctor` (connectivity/config/TLS checks), and `orcaster chat` (local text-only REPL).
4. **Liveness, reconnect & shutdown:** On ARI disconnect (e.g., Asterisk restarted alone), reconnect with backoff for 15–30 s before exiting non-zero; treat unreachable harnesses as degraded, not fatal. On `SIGTERM`, close any active call cleanly and wait 3–5 s for in-flight `send()` calls to record receipts before exiting.

## Revisit Trigger

Split packages only if an independent reusable library is published. Reconsider Go only if profiling shows Node.js audio glitches or single-binary distribution becomes a hard goal. Reintroduce a containerized Gateway only alongside a verified remote-only or sandboxed harness+workspace container / VM boundary (never mount Docker socket or host `$HOME` into a container).
