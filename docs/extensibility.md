# Extensibility & Contracts

The two TypeScript interfaces behind Orcaster, plus the example `config.yaml`. Adapters are plain modules in `src/voice/` and `src/harnesses/` selected by config (no dynamic plugin loader).

## 1. `VoiceProvider` (`src/voice/`)

```typescript
export interface ToolSpec {
  name: string;
  description: string;
  /** Flat JSON Schema subset only (object, string, number, boolean, enum, required) — no anyOf/$ref/additionalProperties. */
  parameters: {
    type: 'object';
    properties: Record<string, { type: 'string' | 'number' | 'integer' | 'boolean'; description?: string; enum?: string[] }>;
    required?: string[];
  };
}

export interface PcmPort {
  readonly sampleRate: 16000 | 24000;
  readonly input: AsyncIterable<Uint8Array>; // mono PCM16 LE from caller
  play(chunk: Uint8Array, generation: number): Promise<void>; // ignores stale generations
  flush(): Promise<{ playedMs: number; exact: boolean }>;
}

export interface VoiceProvider {
  readonly id: string;
  readonly preferredSampleRate: 16000 | 24000;
  open(opts: {
    port: PcmPort;
    instructions: string;
    language?: string; // optional pass-through; omit for auto-detect
    tools: ToolSpec[];
    signal: AbortSignal;
  }): Promise<VoiceSession>;
}

export interface VoiceSession {
  readonly events: AsyncIterable<VoiceEvent>;
  sendToolResult(callId: string, result: unknown): Promise<void>;
  injectContext(text: string, opts: { speak: boolean; untrusted: boolean }): Promise<void>;
  close(reason?: string): Promise<void>; // idempotent
}

export type VoiceEvent =
  | { type: 'ready' }
  | { type: 'speech_started' }
  | { type: 'speech_stopped' }
  | { type: 'transcript'; role: 'user' | 'assistant'; text: string; final: boolean }
  | { type: 'tool_call'; callId: string; name: string; args: unknown }
  | { type: 'interrupted' }
  | { type: 'closed'; reason?: string };
```

| Adapter | Codec | Resampling | Target |
| --- | --- | --- | --- |
| `openai-ws` | `slin24` (24 kHz) | None | M2 (reference) |
| `gemini-ws` | `slin16` (16 kHz) | Output only (stateful 24→16 kHz) | M4 (validates contract) |
| `mock` | Synthetic | None | M2 (CI) |

*Rule:* Use a stateful streaming resampler whenever sample rates differ (offload to a worker thread if event-loop lag exceeds 5 ms p99). Keep PCM16 chunks even-byte aligned (2 bytes/sample). Never touch DTMF, PINs, or harness credentials inside a `VoiceProvider`. Composable local STT+LLM+TTS pipelines implement the same interface. If Direct SIP is ever needed ([ADR-0001](adr/0001-local-media-bridge.md)), widen `port` to a union at that point.

## 2. `HarnessAdapter` (`src/harnesses/`)

Capabilities live **per target** (e.g., an Orca chat agent supports steering while a terminal agent does not).

```typescript
export interface Target {
  id: string;        // gateway-scoped opaque ID (adapter keeps native locator private)
  name: string;
  project: string;
  capabilities: {
    independent: boolean; // false for gateway-owned stdio children (refused for durable send)
    nativeRetry: boolean;
    steer: boolean;
    cancel: boolean;
  };
}

export type SendResult =
  | { status: 'sent'; receipt?: string }
  | { status: 'failed'; reason: string }   // provably not delivered
  | { status: 'unknown'; reason: string }; // timeout or crash; never auto-retry

export interface HarnessAdapter {
  readonly id: string;
  listTargets(allowedProjects: string[]): Promise<Target[]>;
  getStatus(targetId: string): Promise<{
    state: 'running' | 'waiting_for_input' | 'done' | 'failed' | 'unreachable' | 'unknown';
    observedAt: string;
    lastOutputAt?: string;
    detail?: string;
  }>;
  read(targetId: string, limit: number): Promise<{ role: string; text: string; at?: string }[]>;
  send(targetId: string, text: string, idempotencyKey: string): Promise<SendResult>;
  reconcile?(receipt: string): Promise<{ state: string; detail?: string }>;
  steer?(targetId: string, text: string): Promise<SendResult>;
  cancel?(targetId: string): Promise<{ ok: boolean; detail?: string }>;
}
```

- **Planned adapters:** `orca` (CLI-first, M3), `mock` (CI, M3), `codex` (`codex app-server` over WS, M4). Future options: `claude` (`--bg` / supervised), `pi` (supervised RPC), `acp`.
- **Rules:** Never mark a gateway-owned stdio child as `independent: true`. Never fake approvals by typing `"yes"` as text. Return `unknown` (not `failed`) on timeout or lost response. Namespace target IDs as `${harness.id}/${target.id}` inside `src/tools.ts` to avoid collisions across harnesses. Route all CLI calls through `src/exec.ts`.

## 3. Example `config.yaml`

Secrets (API keys, SIP/ARI passwords) come from `.env` or mounted secret files, never from `config.yaml`.

```yaml
sip:
  bind_address: "10.0.0.10"        # private VPN/LAN IP (never 0.0.0.0)
  port: 5060
  extension: "100"
  transport: "tcp"                 # tcp (inside encrypted VPN) or tls (plain LAN)
  codecs: ["g722", "opus"]         # g722 works on ARM64; opus optional on x86_64
  allowed_endpoints: ["owner-phone"]
  max_concurrent_calls: 1
  max_call_minutes: 60
  idle_timeout_seconds: 120
  rtp_timeout_seconds: 30

voice:
  provider: "openai-ws"            # openai-ws | gemini-ws | mock
  model: "gpt-live-1.1"
  # voice: ""                      # optional provider voice name
  # base_url: ""                   # optional override (regional or self-hosted endpoint)
  # language: ""                   # optional pass-through; omit for auto-detect
  # options: {}                    # optional provider-specific settings (e.g. VAD)

harnesses:
  - id: "primary-orca"
    type: "orca"
    binary: "/usr/local/bin/orca-ide"
    environment: "dev-host"
    allowed_projects: ["app"]      # [] denies all; "*" wildcards are rejected
    read_only: false

# Optional arbitrary UTF-8 aliases in any language
aliases:
  app: ["main app", "core"]
  "primary-orca/app/reviewer": ["reviewer", "code review"]

security:
  record_audio: false
  confirm_dtmf_targets: []         # optional per-target in-memory DTMF confirm
```
