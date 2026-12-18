# Threat Model: Orcaster

## 1. System context

Orcaster is a single-owner, self-hosted, MIT-licensed voice gateway connecting a standard SIP client over a private network (VPN or LAN) to a conversational voice AI model and independent coding-agent harnesses. It runs as two containers: Asterisk/PJSIP and an unprivileged Node.js/TypeScript Gateway storing bounded dispatch state in `data/state.json`.

The owner is **not** an adversary on their own private call (speech errors are misrecognition, not attack). Public PSTN, outbound calls, and Direct SIP webhooks are disabled by default.

## 2. Assets

| asset | description | sensitivity |
|---|---|---|
| agent_authority | Dispatching prompts, steering, or cancelling coding agents with shell/Git/repo access | critical |
| credentials | Voice API keys, SIP/ARI passwords, harness pairing credentials | critical |
| repo_data | Project names, transcripts, and task summaries | high |
| budget | Paid voice API usage and optional PSTN billing | high |
| voice_privacy | Live audio, transcripts, and logs | high |
| availability | Owner's access to extension `100` over private network | medium |

## 3. Entry points & trust boundaries

| entry_point | description | trust_boundary | reachable_assets |
|---|---|---|---|
| private_sip | SIP TCP/TLS + SRTP over private VPN/LAN | private peer -> authenticated PJSIP endpoint | agent_authority, repo_data, budget, voice_privacy, availability |
| internal_ari_ws | Private ARI and `chan_websocket` between Asterisk and Gateway | internal network -> call control & origination | agent_authority, budget, voice_privacy, availability |
| voice_tools | Tool calls emitted by the VoiceProvider | LLM output -> `src/tools.ts` | agent_authority, repo_data, budget |
| external_text | `read()` transcripts and summaries injected into voice context | untrusted repo/PR/web text -> voice model context | agent_authority, repo_data |
| harness_cli_rpc | `src/exec.ts` / RPC calls to harness hosts | Gateway -> external harness runtime | agent_authority, credentials, repo_data |
| config_files | `config.yaml`, `.env`, `data/state.json` | host operator -> Gateway | credentials, agent_authority, availability |

## 4. Threats

| id | threat | actor | surface | asset | impact | likelihood | status | controls | evidence |
|---|---|---|---|---|---|---|---|---|---|
| T1 | Indirect code execution via free-form prompt sent to a shell-capable coding agent | remote_auth | voice_tools, harness_cli_rpc | agent_authority, repo_data | critical | possible | partially_mitigated | No shell tool on Gateway; project allowlists; optional `confirm_dtmf_targets`; relies on harness sandboxing and native approvals | |
| T2 | Indirect prompt injection in repo/PR/web text returned by `read()` triggers an autonomous write or project switch | remote_unauth | external_text, voice_tools | agent_authority, repo_data | critical | rare | partially_mitigated | `blockWritesUntilNextUserTurn` blocks writes and `select_project` after untrusted text until a new inbound user speech turn; max 1 write/turn; no `resolve_approval` tool; Gateway announces actual target; optional DTMF confirm. (Residual: text persists on later turns; see [ADR-0002](adr/0002-call-admission-and-security.md)) | |
| T3 | Unauthorized caller bypasses admission (unauthorized private peer, `0.0.0.0` host-network bind, unsolicited media socket, or direct cloud SIP URI) | remote_unauth | private_sip, internal_ari_ws | agent_authority, repo_data, budget | critical | rare | mitigated | Local bridge (D3) eliminates public webhook & direct SIP URI; dedicated cloud project without SIP webhook; PJSIP bound strictly to `<private-ip>` (never `0.0.0.0`); RTP narrowed to `10000–10020`; private network ACL + strong per-device PJSIP auth; ≥128-bit in-memory media token (5 s TTL) | |
| T4 | Exposed ARI credentials or permissive dialplan enable arbitrary outbound calls (toll fraud) | adjacent_network | internal_ari_ws | budget, credentials | critical | rare | mitigated | ARI bound to internal network with strong auth and zero published ports; zero outbound PSTN routes in default dialplan | |
| T5 | Broad container mounts or harness pairing escalate a Gateway compromise to full host/desktop control | local_user | harness_cli_rpc, config_files | agent_authority, credentials | critical | rare | mitigated | Non-root read-only container, `cap_drop: [ALL]`, `no-new-privileges`, pinned digests, writable `/data` only, no Docker socket or `$HOME`/`~/.ssh`; pinned Orca CLI paired without `--grant-desktop-control`; `orca serve --bind <private-ip> --refuse-public` | |
| T6 | Subprocess option injection (`--flag`), binary collision, or env leakage corrupts harness calls | remote_auth | harness_cli_rpc | agent_authority, credentials | high | rare | mitigated | `src/exec.ts`: pinned binary verified at startup, `execFile` (no shell), strict ID regex, stdin preferred, leading-dash guard, scrubbed env, timeout/buffer caps, `init: true` | |
| T7 | Cross-project context leak or secret leakage from `read()` to cloud voice provider | remote_auth | voice_tools, external_text | repo_data, credentials | high | possible | mitigated | `select_project` closes/reopens `VoiceSession` with `this.session !== activeSession` stale-result guard; ANSI strip, 4–8 KB cap & best-effort regex secret scrubber before sending `read()` output to cloud voice AI; deterministic alias match; writes refuse ambiguous targets | |
| T8 | Billing runaway from orphaned, dead-peer, or stuck calls | remote_auth | private_sip, voice_tools | budget | high | rare | mitigated | `max_concurrent_calls=1`; dual duration caps (Asterisk + Gateway); idle timeout; Asterisk `rtp_timeout=30`; startup orphan sweep; provider dashboard spending cap | |
| T9 | Misconfiguration cliff (zero/negative timeout, empty secret, wildcard `*`, typo) weakens security at startup | local_admin | config_files | agent_authority, credentials | high | possible | mitigated | Strict Zod validation rejecting unknown keys, zero/negative limits, empty secrets, empty `allowed_endpoints`, and `"*"` wildcards (`allowed_projects: []` denies all); redacted stdout logs; zero raw audio recording by default | |

## 5. Deprioritized

| threat | reason |
|---|---|
| Multi-tenant isolation | Out of scope (single-owner deployment). |
| Adversarial owner on own authenticated call | Owner is the sole principal; only misrecognition applies. |
| Optional PSTN / outbound / Direct SIP threats | Deferred features disabled by default; see [ADR-0002](adr/0002-call-admission-and-security.md) for required gates before enabling. |
| Root compromise of host server or cloud provider retention | Outside software trust boundary; use a local `VoiceProvider` for offline audio. |

## 6. Open questions

- `OQ-1`: Permission scope of a paired Orca identity (without `--grant-desktop-control`) from inside a container (`V-05`).
- `OQ-2`: Leading-dash safety of `orca agent send --text` and caller-supplied `--retry-request` behavior (`V-04`).

## 7. Provenance

- mode: bootstrap (pre-implementation architecture review)
- date: 2026-12-16
- target: Orcaster v1 architecture
- inputs: `docs/discovery.md`, `docs/architecture.md`, `docs/reviews.md`
- owner: unset

## 8. Recommended mitigations

| mitigation | threat_ids | closes_class | effort |
|---|---|---|---|
| Local `chan_websocket` bridge with ≥128-bit in-memory media tokens and dedicated cloud project without SIP webhooks | T3, T4, T8 | yes | M |
| `blockWritesUntilNextUserTurn` + max 1 write/turn + Gateway-announced target + optional DTMF confirm | T1, T2 | partial | S |
| Close/reopen `VoiceSession` on `select_project` | T7 | yes | S |
| Route all CLI calls through `src/exec.ts` (pinned binary, `execFile`, scrubbed env, caps, `init: true`) | T5, T6 | yes | S |
| Non-root container, pinned Orca CLI without `--grant-desktop-control`, zero Docker socket | T4, T5 | partial | M |
| Strict Zod config validation + dual call-duration caps + provider dashboard spending cap | T8, T9 | yes | S |
