# ADR-0003: Adapter Contracts & CLI-First Orca Integration

- **Status:** Accepted · **Date:** 2026-12-16 · **Review:** [Rounds 1–2](../reviews.md)

## Decision

Define two small, statically registered TypeScript interfaces in [extensibility.md](../extensibility.md):

1. **`VoiceProvider`:** Inject `PcmPort` (`play` + `flush() → { playedMs, exact }`, even-byte PCM16 aligned) directly into `open()` so each adapter owns its wire protocol, resampling, and provider-specific truncation math. Handle provider WebSocket max-duration limits (e.g., 10–60 min) via `sessionResumption` or clean session reopen with compact summary; on unexpected drop, play a short pre-baked Asterisk sound via ARI and hang up cleanly. Keep `ToolSpec.parameters` to a flat JSON Schema subset (`object`, `string`, `number`, `boolean`, `enum`, `required`) for cross-provider compatibility (OpenAI, Gemini, local). No dead `provider-sip` branch, no dynamic plugin loader.
2. **`HarnessAdapter` (CLI-first for Orca):** Declare `capabilities` **per target** (`independent`, `nativeRetry`, `steer`, `cancel`). Start with `orca` invoking pinned `orca ... --json` via `src/exec.ts` — Plugin Host API `1.10` lacks `bot.*`, `agent.send/read`, and `orchestration.*` ([discovery.md](../discovery.md)). Keep ACP as a future adapter, not a mandatory core layer.

## Orca Adapter Rules

- Verify pinned binary path and `--version` at startup (avoids Linux GNOME `orca` collision).
- Hide `--environment` vs. `--on` vs. `--host ssh:<id>` routing and native session IDs inside `src/harnesses/orca.ts`.
- Use `agent send` for chat agents and `orchestration send --body-file -` for bots/terminals; never silently swap them.
- Map both `blocked` and `waiting` to `waiting_for_input`.
- Never mark gateway-owned stdio children as `independent: true`.

## Revisit Trigger

Validate `VoiceProvider` with `gemini-ws` and `HarnessAdapter` with `codex app-server` (WS) in M4. Add optional event streaming only if active-call polling feels slow or Orca ships a CLI subscribe command.
