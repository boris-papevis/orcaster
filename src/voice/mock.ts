import { AsyncQueue, type VoiceEvent, type VoiceOpenOptions, type VoiceProvider, type VoiceSession } from './types.js';

export class MockVoiceSession implements VoiceSession {
  readonly events = new AsyncQueue<VoiceEvent>();
  readonly toolResults: Array<{ callId: string; result: unknown }> = [];
  readonly injected: Array<{ text: string; speak: boolean; untrusted: boolean }> = [];
  readonly receivedAudio: Uint8Array[] = [];
  closed = false;
  closeReason?: string;

  constructor(readonly opts: VoiceOpenOptions) {
    void this.drainInput();
    this.events.push({ type: 'ready' });
  }

  private async drainInput(): Promise<void> {
    try {
      for await (const chunk of this.opts.port.input) {
        if (this.closed) break;
        this.receivedAudio.push(chunk);
      }
    } catch {
      // Input stream closed.
    }
  }

  emit(event: VoiceEvent): void {
    if (!this.closed) this.events.push(event);
  }

  async sendToolResult(callId: string, result: unknown): Promise<void> {
    this.toolResults.push({ callId, result });
  }

  async injectContext(text: string, opts: { speak: boolean; untrusted: boolean }): Promise<void> {
    this.injected.push({ text, ...opts });
  }

  async close(reason = 'local'): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.closeReason = reason;
    this.events.push({ type: 'closed', reason });
    this.events.close();
  }
}

export class MockVoiceProvider implements VoiceProvider {
  readonly id = 'mock';
  readonly preferredSampleRate = 24000 as const;
  readonly sessions: MockVoiceSession[] = [];
  onOpen?: (session: MockVoiceSession) => void;

  async open(opts: VoiceOpenOptions): Promise<VoiceSession> {
    const session = new MockVoiceSession(opts);
    this.sessions.push(session);
    this.onOpen?.(session);
    return session;
  }
}
