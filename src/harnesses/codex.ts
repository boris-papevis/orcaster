import path from 'node:path';
import WebSocket from 'ws';
import type { HarnessAdapter, HarnessMessage, SendResult, Target, TargetStatus } from './types.js';

export interface CodexAdapterConfig {
  id: string;
  /** WebSocket endpoint of an independently supervised `codex app-server` instance. */
  endpoint: string;
  token?: string;
  timeoutMs?: number;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

interface CodexThread {
  id?: string;
  title?: string;
  preview?: string;
  cwd?: string;
  status?: { type?: string } | string;
  updatedAt?: number;
  turns?: Array<{
    id?: string;
    status?: string;
    items?: Array<{ type?: string; role?: string; text?: string; content?: Array<{ text?: string }> }>;
  }>;
}

function mapCodexStatus(raw: CodexThread['status']): TargetStatus['state'] {
  const s = typeof raw === 'string' ? raw : raw?.type;
  switch (s) {
    case 'active':
    case 'running':
    case 'inProgress':
      return 'running';
    case 'waitingOnApproval':
    case 'waitingForInput':
    case 'waiting_for_input':
      return 'waiting_for_input';
    case 'idle':
    case 'completed':
      return 'done';
    case 'systemError':
    case 'failed':
      return 'failed';
    default:
      return 'unknown';
  }
}

export class CodexAppServerAdapter implements HarnessAdapter {
  readonly id: string;
  private ws: WebSocket | null = null;
  private connecting: Promise<void> | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRpc>();
  private readonly timeoutMs: number;

  constructor(private readonly cfg: CodexAdapterConfig) {
    this.id = cfg.id;
    this.timeoutMs = cfg.timeoutMs ?? 15_000;
  }

  private async ensureConnected(): Promise<void> {
    if (this.ws?.readyState === WebSocket.OPEN) return;
    if (this.connecting) return this.connecting;

    this.connecting = (async () => {
      const headers = this.cfg.token ? { Authorization: `Bearer ${this.cfg.token}` } : undefined;
      const ws = new WebSocket(this.cfg.endpoint, { headers });
      await new Promise<void>((resolve, reject) => {
        ws.once('open', resolve);
        ws.once('error', reject);
      });
      this.ws = ws;
      ws.on('message', (raw) => this.handleMessage(raw.toString('utf8')));
      ws.on('close', () => this.resetSocket(new Error('codex app-server disconnected')));
      ws.on('error', (err) => this.resetSocket(err));

      await this.rawCall('initialize', { clientInfo: { name: 'orcaster', version: '0.1.0' } });
      ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'initialized' }));
    })();

    try {
      await this.connecting;
    } finally {
      this.connecting = null;
    }
  }

  private resetSocket(err: Error): void {
    this.ws = null;
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
  }

  private handleMessage(raw: string): void {
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let msg: { id?: number; result?: unknown; error?: { message?: string; code?: number } };
      try {
        msg = JSON.parse(line) as typeof msg;
      } catch {
        continue;
      }
      if (typeof msg.id === 'number') {
        const p = this.pending.get(msg.id);
        if (!p) continue;
        clearTimeout(p.timer);
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message ?? `rpc_error_${msg.error.code}`));
        else p.resolve(msg.result);
      }
    }
  }

  private rawCall<T>(method: string, params?: Record<string, unknown>): Promise<T> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('codex socket not open'));
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`RPC timeout: ${method}`));
      }, this.timeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.ws!.send(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }));
    });
  }

  private async call<T>(method: string, params?: Record<string, unknown>): Promise<T> {
    await this.ensureConnected();
    return this.rawCall<T>(method, params);
  }

  async listTargets(allowedProjects: string[]): Promise<Target[]> {
    if (allowedProjects.length === 0) return [];
    const allowAll = allowedProjects.includes('*');
    const allowedMap = new Map(allowedProjects.filter((p) => p !== '*').map((p) => [p.toLowerCase(), p]));
    const res = await this.call<{ data?: CodexThread[]; threads?: CodexThread[] }>('thread/list', {});
    const threads = res.data ?? res.threads ?? [];
    const out: Target[] = [];
    for (const t of threads) {
      if (!t.id) continue;
      const rawProj = t.cwd ? path.basename(t.cwd.replace(/\\/g, '/')) : '';
      const canonical = allowedMap.get(rawProj.toLowerCase()) ?? (allowAll ? rawProj || 'default' : undefined);
      if (!canonical) continue;
      out.push({
        id: t.id,
        name: t.title?.trim() || t.preview?.slice(0, 48).trim() || t.id,
        project: canonical,
        capabilities: { independent: true, nativeRetry: false, steer: true, cancel: true },
      });
    }
    return out;
  }

  async getStatus(targetId: string): Promise<TargetStatus> {
    const observedAt = new Date().toISOString();
    try {
      const res = await this.call<{ thread?: CodexThread } & CodexThread>('thread/read', { threadId: targetId, includeTurns: false });
      const thread = res.thread ?? res;
      return {
        state: mapCodexStatus(thread.status),
        observedAt,
        lastOutputAt: typeof thread.updatedAt === 'number' ? new Date(thread.updatedAt * (thread.updatedAt < 1e12 ? 1000 : 1)).toISOString() : undefined,
      };
    } catch (err) {
      return { state: 'unreachable', observedAt, detail: err instanceof Error ? err.message : 'unreachable' };
    }
  }

  async read(targetId: string, limit: number): Promise<HarnessMessage[]> {
    const res = await this.call<{ thread?: CodexThread } & CodexThread>('thread/read', { threadId: targetId, includeTurns: true });
    const thread = res.thread ?? res;
    const msgs: HarnessMessage[] = [];
    for (const turn of thread.turns ?? []) {
      for (const item of turn.items ?? []) {
        const text = item.text ?? item.content?.map((c) => c.text ?? '').join('') ?? '';
        if (!text.trim()) continue;
        const role = item.role ?? (item.type === 'userMessage' ? 'user' : 'assistant');
        msgs.push({ role, text });
      }
    }
    return msgs.slice(-Math.max(1, limit));
  }

  async send(targetId: string, text: string, _idempotencyKey: string): Promise<SendResult> {
    try {
      const res = await this.call<{ turn?: { id?: string }; turnId?: string }>('turn/start', {
        threadId: targetId,
        input: [{ type: 'text', text }],
      });
      return { status: 'sent', receipt: res.turn?.id ?? res.turnId };
    } catch (err) {
      return { status: 'unknown', reason: err instanceof Error ? err.message : 'rpc_failed' };
    }
  }

  async steer(targetId: string, text: string): Promise<SendResult> {
    try {
      const res = await this.call<{ turnId?: string }>('turn/steer', {
        threadId: targetId,
        input: [{ type: 'text', text }],
      });
      return { status: 'sent', receipt: res.turnId };
    } catch (err) {
      return { status: 'unknown', reason: err instanceof Error ? err.message : 'rpc_failed' };
    }
  }

  async cancel(targetId: string): Promise<{ ok: boolean; detail?: string }> {
    try {
      await this.call('turn/interrupt', { threadId: targetId });
      return { ok: true, detail: 'interrupted' };
    } catch (err) {
      return { ok: false, detail: err instanceof Error ? err.message : 'interrupt_failed' };
    }
  }

  close(): void {
    this.ws?.close();
    this.resetSocket(new Error('closed'));
  }
}
