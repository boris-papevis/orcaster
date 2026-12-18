# ADR-0002: Local Call Admission, Minimal Guard & Deferred Features

- **Status:** Accepted · **Date:** 2026-12-16 · **Review:** [Rounds 1–3](../reviews.md)

## Decision

1. **Local admission (D3):** Private SIP requires network ACLs **and** strong per-device revocable PJSIP credentials (revoke by rotating/removing the endpoint password in `.env`/`config.yaml`, restarting Asterisk/Orcaster, and revoking the VPN peer). Always bind PJSIP explicitly to `<private-ip>:<port>` (never `0.0.0.0`, even under `network_mode: host`), bind Asterisk ARI and `chan_websocket` to loopback/internal network with zero published ports and strong auth, and shrink Asterisk's RTP range to `10000–10020`. Mint an in-memory ≥128-bit single-use token per call (5 s TTL, deleted on hangup); reject any `chan_websocket` lacking a matching token. Use a dedicated cloud project with **no** SIP webhook configured.
2. **Dual limits:** Enforce `max_concurrent_calls=1`, `idle_timeout_seconds`, and `max_call_minutes` independently in Asterisk and Orcaster; sweep orphaned channels on startup; set dollar spending caps in the provider dashboard.
3. **Minimal indirect prompt-injection guard:** On a private call, the owner is not an adversary — the only injection vector is external untrusted text (`read()` or injected summaries) entering model context.
   - Fixed typed tools only (`list_targets`, `select_project`, `select_target`, `get_status`, `read`, `send_task`, optional `steer`/`cancel`). Never expose a shell tool or `resolve_approval`.
   - `blockWritesUntilNextUserTurn` (one in-memory boolean): set when untrusted text enters the session; rejects writes and `select_project` until a new inbound owner speech turn begins. Max 1 write per turn.
   - Gateway (not model prose) announces the actual target after every `send_task`.
   - `select_project` closes and reopens `VoiceSession` so prior project context cannot leak; async handlers guard `if (this.session !== activeSession) return;` to drop stale results from the old session.
   - Strip ANSI escape codes, cap `read()` output (4–8 KB tail), and apply best-effort regex secret redaction before sending output to a cloud `VoiceProvider`.
   - Optional in-memory DTMF confirmation (via Asterisk ARI, short TTL) for targets listed in `security.confirm_dtmf_targets`. `cancel` stays unconfirmed so stopping a runaway agent is fast.
   - *Residual risk:* untrusted text persists on later turns; real containment lives in harness-side sandboxing and native approvals.
4. **Deferred features (off by default, not in M2/M3):**
   - *Public PSTN:* separate dialplan, E.164 allowlist + DTMF PIN collected before AI opens, `read-only` default, PSTN-only lockout (never locks private SIP), canary PIN zero-log check.
   - *Outbound calls:* policy-triggered only (never model-triggered), whitelisted destinations in Gateway and dialplan, generic prompt + fresh post-answer DTMF PIN before speaking content (never trust AMD).
   - *Direct SIP (if ADR-0001 trigger fires):* strip inbound `X-Orcaster-*`, inject ≥128-bit short-TTL token, verify raw webhook signature, atomically bind `token_hash → first provider_call_id`.

## Verification Gates

- `S-01` (M2): reject unauthorized SIP, unsolicited `chan_websocket`, and concurrent-call overflow.
- `S-02` (M3): reject same-turn `read → send_task` and `read → select_project`, verify project-switch session reset and ambiguous alias refusal on writes.
