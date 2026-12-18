import type { HarnessAdapter, HarnessMessage, SendResult, Target, TargetStatus } from './types.js';

export class MockHarnessAdapter implements HarnessAdapter {
  readonly sent: Array<{ targetId: string; text: string; key: string }> = [];
  nextSendResult?: SendResult;
  messages = new Map<string, HarnessMessage[]>();
  statuses = new Map<string, TargetStatus>();

  constructor(
    readonly id = 'mock',
    public targets: Target[] = [
      {
        id: 'reviewer',
        name: 'reviewer',
        project: 'app',
        capabilities: { independent: true, nativeRetry: true, steer: true, cancel: true },
      },
    ],
  ) {}

  async listTargets(allowedProjects: string[]): Promise<Target[]> {
    const allowed = new Set(allowedProjects);
    if (allowed.has('*')) return [...this.targets];
    return this.targets.filter((t) => allowed.has(t.project));
  }

  async getStatus(targetId: string): Promise<TargetStatus> {
    return (
      this.statuses.get(targetId) ?? {
        state: 'done',
        observedAt: new Date().toISOString(),
        detail: 'idle',
      }
    );
  }

  async read(targetId: string, limit: number): Promise<HarnessMessage[]> {
    const list = this.messages.get(targetId) ?? [{ role: 'assistant', text: 'All tests passed.' }];
    return list.slice(-limit);
  }

  async send(targetId: string, text: string, idempotencyKey: string): Promise<SendResult> {
    this.sent.push({ targetId, text, key: idempotencyKey });
    return this.nextSendResult ?? { status: 'sent', receipt: `rcpt_${this.sent.length}` };
  }

  async steer(targetId: string, text: string): Promise<SendResult> {
    this.sent.push({ targetId, text: `[steer] ${text}`, key: 'steer' });
    return { status: 'sent', receipt: `steer_${this.sent.length}` };
  }

  async cancel(): Promise<{ ok: boolean; detail?: string }> {
    return { ok: true, detail: 'cancelled' };
  }
}
