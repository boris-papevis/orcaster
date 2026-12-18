export interface ToolSpec {
  name: string;
  description: string;
  /** Flat JSON Schema subset only (object, string, number, integer, boolean, enum, required). */
  parameters: {
    type: 'object';
    properties: Record<
      string,
      { type: 'string' | 'number' | 'integer' | 'boolean'; description?: string; enum?: string[] }
    >;
    required?: string[];
  };
}

export interface PcmPort {
  readonly sampleRate: 16000 | 24000;
  readonly input: AsyncIterable<Uint8Array>;
  /** Current monotonic playback generation; increments on flush() so reopened sessions stay in sync. */
  readonly currentGeneration?: number;
  play(chunk: Uint8Array, generation: number): Promise<void>;
  /** Pads and sends any trailing sub-frame PCM bytes at the end of a spoken turn. */
  finish?(): Promise<void>;
  /** Resets per-item playback timer/byte estimate when a new assistant audio item begins. */
  resetTurn?(): void;
  /** Waits until queued paced outbound audio has been handed to the media socket. */
  waitUntilDrained?(timeoutMs?: number): Promise<void>;
  flush(): Promise<{ playedMs: number; exact: boolean }>;
}

export interface VoiceOpenOptions {
  port: PcmPort;
  instructions: string;
  language?: string;
  transcribeInput?: boolean;
  resumeHandle?: string;
  tools: ToolSpec[];
  signal: AbortSignal;
}

export interface VoiceProvider {
  readonly id: string;
  readonly preferredSampleRate: 16000 | 24000;
  open(opts: VoiceOpenOptions): Promise<VoiceSession>;
}

export interface VoiceSession {
  readonly events: AsyncIterable<VoiceEvent>;
  sendToolResult(callId: string, result: unknown): Promise<void>;
  injectContext(text: string, opts: { speak: boolean; untrusted: boolean }): Promise<void>;
  close(reason?: string): Promise<void>;
}

export interface VoiceUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cachedInputTokens: number;
  inputAudioTokens: number;
  inputTextTokens: number;
  outputAudioTokens: number;
  outputTextTokens: number;
}

export type VoiceEvent =
  | { type: 'ready' }
  | { type: 'speech_started' }
  | { type: 'speech_stopped' }
  | { type: 'transcript'; role: 'user' | 'assistant'; text: string; final: boolean }
  | { type: 'tool_call'; callId: string; name: string; args: unknown }
  | { type: 'usage'; usage: VoiceUsage }
  | { type: 'interrupted' }
  | { type: 'session_expiring'; resumeHandle?: string }
  | { type: 'closed'; reason?: string };

export class AsyncQueue<T> implements AsyncIterable<T> {
  private readonly items: T[] = [];
  private readonly waiters: Array<(res: IteratorResult<T>) => void> = [];
  private closed = false;

  push(item: T): void {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter({ value: item, done: false });
    else this.items.push(item);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    while (this.waiters.length > 0) {
      this.waiters.shift()!({ value: undefined as unknown as T, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        if (this.items.length > 0) {
          return Promise.resolve({ value: this.items.shift()!, done: false });
        }
        if (this.closed) {
          return Promise.resolve({ value: undefined as unknown as T, done: true });
        }
        return new Promise<IteratorResult<T>>((resolve) => this.waiters.push(resolve));
      },
    };
  }
}
