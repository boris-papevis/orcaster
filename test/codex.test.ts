import { describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { CodexAppServerAdapter } from '../src/harnesses/codex.js';

describe('CodexAppServerAdapter', () => {
  it('completes JSON-RPC initialize, lists allowlisted threads, reads, sends, steers, cancels, and returns unknown on disconnect', async () => {
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise<void>((r) => wss.once('listening', r));
    const port = (wss.address() as { port: number }).port;
    let auth = '';
    const methods: string[] = [];

    wss.on('connection', (ws, req) => {
      auth = String(req.headers.authorization ?? '');
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as { id?: number; method: string; params?: Record<string, unknown> };
        methods.push(msg.method);
        if (msg.id === undefined) return;
        const reply = (result: unknown) => ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
        if (msg.method === 'initialize') reply({ userAgent: 'codex-test' });
        else if (msg.method === 'thread/list') {
          reply({
            data: [
              { id: 'th-1', title: 'fix auth', cwd: '/workspace/app', status: { type: 'idle' } },
              { id: 'th-2', title: 'private', cwd: '/workspace/secret', status: { type: 'idle' } },
            ],
          });
        } else if (msg.method === 'thread/read') {
          reply({
            thread: {
              id: 'th-1',
              status: { type: 'waitingOnApproval' },
              updatedAt: 1700000000,
              turns: [{ items: [{ role: 'user', text: 'check' }, { role: 'assistant', text: 'done' }] }],
            },
          });
        } else if (msg.method === 'turn/start') {
          const text = ((msg.params?.input as Array<{ text?: string }>)?.[0]?.text) ?? '';
          if (text === 'DROP') { ws.terminate(); return; }
          reply({ turn: { id: 'turn-1' } });
        } else if (msg.method === 'turn/steer') reply({ turnId: 'turn-1' });
        else if (msg.method === 'turn/interrupt') reply({});
      });
    });

    const adapter = new CodexAppServerAdapter({ id: 'cx', endpoint: `ws://127.0.0.1:${port}`, token: 'tok-123' });
    try {
      const targets = await adapter.listTargets(['app']);
      expect(auth).toBe('Bearer tok-123');
      expect(methods.slice(0, 2)).toEqual(['initialize', 'initialized']);
      expect(targets.map((t) => t.id)).toEqual(['th-1']);
      expect(targets[0]?.capabilities).toEqual({ independent: true, nativeRetry: false, steer: true, cancel: true });

      const st = await adapter.getStatus('th-1');
      expect(st.state).toBe('waiting_for_input');

      expect(await adapter.read('th-1', 5)).toEqual([{ role: 'user', text: 'check' }, { role: 'assistant', text: 'done' }]);
      expect(await adapter.send('th-1', 'run tests', 'k1')).toEqual({ status: 'sent', receipt: 'turn-1' });
      expect((await adapter.steer('th-1', 'hurry')).status).toBe('sent');
      expect((await adapter.cancel('th-1')).ok).toBe(true);
      expect((await adapter.send('th-1', 'DROP', 'k2')).status).toBe('unknown');
    } finally {
      adapter.close();
      await new Promise<void>((r) => wss.close(() => r()));
    }
  });
});
