# Design Review Log

All major decisions were reviewed independently in parallel (fresh context, tools disabled) across multiple model vendors (OpenAI, Anthropic, and Google).

## Round 1 — Media Plane, Admission & `VoiceProvider` (2026-12-16)
- **Consensus:** Local Asterisk `chan_websocket` bridge (`1B`) + local admission (`D3`) as v1 default (no public webhook ingress, no direct cloud SIP URI exposure, cost-safe crash teardown, native multi-provider support). Reject provider-initiated outbound SIP (`D2`). Keep 5-step barge-in flush and dual duration caps.
- **Resolved split:** Adopted injected `PcmPort` (`play` + `flush() → { playedMs, exact }`) inside `VoiceProvider.open()` with a generation counter guard.
- **Verified claims:** Confirmed `gpt-live-1.1` supports server-to-server WebSockets (24 kHz PCM16) and Asterisk `chan_websocket` supports `slin24`, `slin16`, and `FLUSH_MEDIA` (zero resampling for OpenAI WS).

## Round 2 — Harnesses, Routing & Stack (2026-12-16)
- **Consensus:** CLI-first Orca adapter (`H1`; Plugin Host API 1.10 lacks bot/chat/orchestration APIs); ACP as a future adapter, not core. Per-target capabilities (notably `independent` lifetime so stdio children aren't treated as restart-safe). Direct typed tools (no second router LLM in v1). Node.js LTS + strict TypeScript + Asterisk container.
- **Verified claims:** Confirmed `orca orchestration request-show` exists, `orca pair` widens loopback unless `--bind` is pinned (omit `--grant-desktop-control`), and `--retry-request` wording implies server-issued IDs (verify in `V-04`). Flagged `--` option injection beyond `execFile`, Docker `init: true`, and Compose not restarting `unhealthy` containers.

## Round 3 — Zero-SQL & Minimal Injection Guard (2026-12-16)
- **Consensus:** Drop SQL/SQLite completely in v1 — atomic `state.json` under OS `flock` is sufficient because harnesses own history and SQLite does not close the external crash-before-receipt window either. Drop the heavy persistent approval table.
- **Caught bypass & split:** Plain "max 1 write per turn" allows `read → send_task` inside the same turn. OpenAI suggested mandatory DTMF for every write after any read; Anthropic warned of confirmation fatigue and proposed blocking writes until a **new inbound user speech turn** + Gateway-announced target + optional per-target DTMF. **Adopted:** Anthropic's per-turn guard, documenting the residual multi-turn risk.

## Simplicity Pass (2026-12-16)
After Round 3, trimmed remaining single-user over-engineering: collapsed the 8-package monorepo into one `src/` package, dropped Fastify (built-in `node:http` + `fetch`), dropped custom Unix-socket IPC (`docker compose restart` on config edits), replaced `audit.jsonl` with redacted stdout JSON logs, collapsed the 3D task state machine to 4 dispatch statuses + live harness status, dropped 24/7 idle polling, replaced custom dollar-pricing tables with provider dashboard caps + call-duration limits, and removed unimplemented stub branches (`provider-sip`, event-bridge hooks) from v1 interfaces.
