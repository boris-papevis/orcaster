# Architecture

How Orcaster works. See [ADRs](adr/README.md) for rationale, [extensibility.md](extensibility.md) for interfaces/config, [threat-model.md](threat-model.md) for security, and [discovery.md](discovery.md) for verified upstream facts.

## 1. Topology

Two containers on one host: **Asterisk/PJSIP** (telephony) and **Orcaster** (a single Node.js/TypeScript process). All voice-provider connections are outbound, so private deployments expose no public HTTP webhook ports ([ADR-0001](adr/0001-local-media-bridge.md)).

```mermaid
flowchart LR
    SIP["SIP Client"] -->|"SIP TCP/TLS + SRTP (private VPN / LAN)"| Ast["Asterisk / PJSIP"]
    subgraph Host["Single Host (Docker Compose)"]
        Ast <-->|"Private ARI (control + DTMF)"| GW["Orcaster Gateway (Node.js / TS)"]
        Ast <-->|"Private chan_websocket (slin24 / slin16)"| GW
        GW <--> State[("data/state.json")]
    end
    GW -->|"Outbound TLS WS"| Voice["VoiceProvider (OpenAI WS, Gemini WS, …)"]
    GW -->|"Paired CLI / RPC (private VPN / LAN)"| Agents["Independent Coding-Agent Harnesses"]
```

### Internal Modules (`src/`)

```text
orcaster/
├── src/
│   ├── index.ts        # Startup, flock lock, optional localhost /health, signal handling
│   ├── cli.ts          # `init` (creds/Asterisk config), `doctor` (checks), `chat` (text REPL)
│   ├── config.ts       # Zod-validated config.yaml + env secrets
│   ├── log.ts          # Redacted stdout JSON logger + best-effort secret scrubber
│   ├── call.ts         # Admission, duration/idle caps, session lifecycle, optional DTMF
│   ├── tools.ts        # Typed tools, UTF-8 alias lookup, turn guard, active-call polling
│   ├── store.ts        # Atomic data/state.json (pending/sent/failed/unknown dispatches)
│   ├── exec.ts         # Hardened subprocess helper (pinned binary, scrubbed env, caps)
│   ├── factory.ts      # Static adapter registry (voice providers & harnesses)
│   ├── asterisk/       # ARI REST/WS client + chan_websocket PcmPort
│   ├── voice/          # VoiceProvider interface + openai-ws, gemini-ws, resample, mock
│   └── harnesses/      # HarnessAdapter interface + orca, codex, mock
├── deploy/             # Dockerfile, compose.yaml, Asterisk config templates, systemd unit
├── docs/               # Documentation
└── test/               # Vitest tests
```

*Dependency rule:* `src/tools.ts`, `src/store.ts`, `src/exec.ts`, and `src/harnesses/` must never import `src/asterisk/` or `src/voice/` (keeps `orcaster chat` and future non-SIP channels trivial).

## 2. Call Lifecycle & Barge-In

```mermaid
sequenceDiagram
    autonumber
    participant Client as "SIP Client"
    participant Ast as "Asterisk"
    participant GW as "Orcaster"
    participant Voice as "VoiceProvider (WS)"
    participant Harness as "HarnessAdapter"

    Client->>Ast: "SIP INVITE (TCP/TLS + SRTP, ext 100)"
    Ast->>GW: "ARI StasisStart (authenticated endpoint)"
    GW->>GW: "Verify allowlist & concurrency=1; mint in-memory media token"
    GW->>Ast: "Answer + open chan_websocket (slin24/slin16, token)"
    Ast-->>GW: "chan_websocket connected (consume token)"
    GW->>Voice: "open(pcmPort, instructions, tools)"

    Client->>Voice: "Spoken request"
    Voice-->>GW: "tool_call(send_task)"
    GW->>GW: "Check allowlist & turn guard; write pending to state.json"
    GW->>Harness: "send(targetId, text, idempotencyKey)"
    Harness-->>GW: "sent(receipt)"
    GW->>GW: "Update state.json -> sent; announce actual target"
    GW-->>Voice: "toolResult(sent)"

    Note over Client,Voice: "Barge-in (user interrupts)"
    Client->>Voice: "New speech"
    Voice->>Ast: "Cancel turn + bump generation + flush() -> FLUSH_MEDIA"
    Voice->>Voice: "Truncate provider history using playedMs"
```

## 3. State & Runtime Behavior

- **Call state (in memory only):** active call ID, media token, `blockWritesUntilNextUserTurn` flag, and any pending DTMF confirmation. Everything resets cleanly on restart (fail closed).
- **Dispatch state (`data/state.json`):** only tracks recent/unresolved dispatches with four statuses: `pending` (saved before calling harness) → `sent` (receipt recorded) | `failed` (clearly refused) | `unknown` (timeout or crash — never auto-retried; ask the owner). See [ADR-0004](adr/0004-state-and-no-database.md).
- **Live task status:** queried on demand from the harness (`running | waiting_for_input | done | failed | unreachable | unknown`, with `observedAt` and optional `lastOutputAt` to spot stalls). On call start, open `sent`/`unknown` items in `state.json` are checked asynchronously (~2 s timeout, never delaying answer). While a call is active, a simple interval checks watched `sent` tasks every few seconds and speaks only when the user is idle (not mid-speech). **No polling runs while idle** (when no call is active).
- **M3 approval boundary:** normal agent questions are answered via `send()`; structural approval gates (`waiting_for_input`) are reported to the owner to approve in the harness UI in M3 (resolved in M4).
- **Logs & limits:** redacted structured JSON logs go to stdout (rotated by Docker/systemd). `max_concurrent_calls = 1`, `idle_timeout_seconds`, and `max_call_minutes` are enforced independently in Asterisk and Orcaster; set dollar spending caps directly in your voice provider's dashboard.
- **Languages:** inherited directly from the configured voice model; optional UTF-8 target aliases are user-defined in `config.yaml`.

## 4. Latency Targets (Warm, Engineering Goals)

| Stage | p50 | p95 |
| --- | ---: | ---: |
| Local `chan_websocket` bridge overhead | ≤30 ms | ≤60 ms |
| Local Orca CLI call (`--json`) | 50 ms | 200 ms |
| End of speech → first audible response | 800 ms | 1500 ms |
| Spoken command → confirmed dispatch | 1200 ms | 2500 ms |

## 5. Milestones

| Milestone | Scope | Exit Gates |
| --- | --- | --- |
| **M1** | Architecture, contracts, threat model, ADRs. | Owner review |
| **M2** | Talk over SIP: Asterisk (`chan_websocket` `slin24`) + Gateway + OpenAI WS + mock provider. | `V-01`, `V-02`, `V-03`, `S-01` |
| **M3** | Control Orca: `orca` adapter, `state.json`, tools, aliases, turn guard, project-switch reset, `doctor`. | `V-04`, `V-05`, `R-01`, `S-02` |
| **M4** | Extend & ship: Gemini Live WS, second harness (`codex app-server` WS), multi-host, Docker images; optional outbound/PSTN only if desired. | Contract tests, install/restart check |
