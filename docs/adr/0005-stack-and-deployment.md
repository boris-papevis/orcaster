# ADR-0005: Single Node.js/TS Package, Minimal Dependencies & Docker Compose

- **Status:** Accepted · **Date:** 2026-12-16 · **Review:** [Round 2 & Simplicity Pass](../reviews.md)

## Decision

Build Orcaster as **one TypeScript package** (`src/`, single `package.json` and `tsconfig.json` — no monorepo) targeting **Node.js 22+ LTS** with minimal runtime dependencies: **`ws`**, **`zod`**, and **`yaml`** (use built-in `fetch` for ARI REST and `node:http` for an optional localhost `/health` check — no Fastify). Deploy alongside a pinned **Asterisk/PJSIP** container via Docker Compose (AMD64/ARM64).

## Operational Rules

1. **Container isolation vs. CLI harnesses:** Run Asterisk and Orcaster on a dedicated Docker bridge network (`orcaster-net`) with explicit host-bound port forwarding (`sip.bind_address` for SIP/RTP, `127.0.0.1` for ARI/health; `media_ws_port` is never published). Run Orcaster as non-root with read-only rootfs, `cap_drop: [ALL]`, `security_opt: [no-new-privileges:true]`, pinned image digests, writable `/data` directory only (`HOME` and `XDG_*` routed under `/data` so pairing state persists), `init: true`, `flock -n /data/orcaster.lock` entrypoint, and **no** Docker socket, `$HOME`, or `~/.ssh` mount. For Variant B, mount/bundle a pinned Linux `orca-ide` CLI paired with `orca serve --bind <private-ip> --refuse-public` **without** `--grant-desktop-control`. *(Variant A: keep Asterisk in Docker and run Orcaster natively on the host — e.g. with local desktop Orca or an unprivileged `systemd` user — reaching Asterisk via `127.0.0.1:8088` and `ws://host.docker.internal:8766`.)*
2. **Hardened subprocess wrapper (`src/exec.ts`):** Pinned absolute binary verified at startup, `execFile` (no shell), strict ID regex validation, stdin preferred (`--body-file -`), leading-dash guard on argv text flags (`V-04`), scrubbed minimal `env`, timeout, max stdout/stderr buffer, and per-host concurrency cap.
3. **Standard Docker lifecycle:** Use `docker compose pull && docker compose up -d` for upgrades (and pinned image tags for rollback) — no custom upgrade/rollback CLI. Provide `orcaster init` (generates `.env` secrets if missing, always regenerates `deploy/asterisk/generated/*` from `config.yaml` without overwriting existing secrets), `orcaster doctor` (connectivity/config checks), and `orcaster chat` (local text-only REPL for testing tools/harnesses without Asterisk or paid voice APIs).
4. **Liveness, reconnect & shutdown:** Compose does not restart `unhealthy` containers automatically. On ARI disconnect (e.g., Asterisk restarted alone), reconnect with backoff for 15–30 s before exiting non-zero; treat unreachable harnesses as degraded, not fatal. On `SIGTERM`, close any active call cleanly and wait 3–5 s for in-flight `send()` calls to record receipts before exiting.

## Revisit Trigger

Split packages only if an independent reusable library is published. Reconsider Go only if profiling shows Node.js audio glitches or single-binary distribution becomes a hard goal.
