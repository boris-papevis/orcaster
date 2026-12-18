import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import type { TelephonyControl } from '../src/asterisk/ari.js';
import { ChanWebSocketPcmPort } from '../src/asterisk/pcm-port.js';
import { CallController } from '../src/call.js';
import { configSchema } from '../src/config.js';
import { MockHarnessAdapter } from '../src/harnesses/mock.js';
import { DispatchStore } from '../src/store.js';
import { ToolRuntime } from '../src/tools.js';
import { MockVoiceProvider } from '../src/voice/mock.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function setup(confirmTargets: string[] = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orcaster-call-'));
  dirs.push(dir);
  const cfg = configSchema.parse({
    sip: { bind_address: '10.0.0.10', allowed_endpoints: ['owner-phone'], max_concurrent_calls: 1 },
    asterisk: {},
    voice: { provider: 'mock', model: 'mock-1' },
    security: { confirm_dtmf_targets: confirmTargets, dtmf_confirm_ttl_seconds: 5 },
  });
  const store = DispatchStore.open(dir);
  const harness = new MockHarnessAdapter('h1', [
    { id: 'rev', name: 'reviewer', project: 'app', capabilities: { independent: true, nativeRetry: true, steer: true, cancel: true } },
    { id: 'stdio', name: 'local', project: 'app', capabilities: { independent: false, nativeRetry: false, steer: false, cancel: false } },
    { id: 'ops', name: 'ops', project: 'other', capabilities: { independent: true, nativeRetry: false, steer: false, cancel: false } },
  ]);
  const tools = new ToolRuntime(cfg, store, [{ adapter: harness, allowedProjects: ['app', 'other'], readOnly: false }]);
  const voice = new MockVoiceProvider();
  const hangups: Array<{ id: string; reason?: string }> = [];
  const telephony: TelephonyControl = {
    answer: async () => {},
    hangup: async (id, reason) => { hangups.push({ id, reason }); },
    playSound: async () => {},
    attachExternalMedia: async () => 'bridge-1',
    destroyBridge: async () => {},
  };
  const media = {
    expectMedia: (rate: 16000 | 24000) => ({
      channelId: 'tok',
      ready: Promise.resolve(
        new ChanWebSocketPcmPort({ readyState: WebSocket.OPEN, bufferedAmount: 0, send: () => {}, close: () => {}, on: () => {} }, rate),
      ),
      cancel: () => {},
    }),
  };
  const ctrl = new CallController(cfg, telephony, media, voice, tools);
  return { ctrl, voice, harness, store, hangups };
}

const tick = () => new Promise((r) => setTimeout(r, 20));

describe('CallController security & turn guard (gates S-01, S-02)', () => {
  it('rejects unauthorized SIP endpoint, ignores WebSocket legs, and enforces max_concurrent_calls=1', async () => {
    const { ctrl, hangups, voice } = setup();
    await ctrl.handleStasisStart({ id: 'ws1', name: 'WebSocket/orcaster/0x1' });
    expect(ctrl.activeCount).toBe(0);

    await ctrl.handleStasisStart({ id: 'bad', name: 'PJSIP/intruder-0001' });
    expect(hangups.some((h) => h.id === 'bad')).toBe(true);
    expect(voice.sessions.length).toBe(0);

    await ctrl.handleStasisStart({ id: 'c1', name: 'PJSIP/owner-phone-0001' });
    expect(ctrl.activeCount).toBe(1);

    await ctrl.handleStasisStart({ id: 'c2', name: 'PJSIP/owner-phone-0002' });
    expect(hangups.some((h) => h.id === 'c2' && h.reason === 'busy')).toBe(true);
    await ctrl.shutdownAll();
  });

  it('blocks same-turn read -> send_task and read -> select_project until a new user speech turn', async () => {
    const { ctrl, voice, harness } = setup();
    await ctrl.handleStasisStart({ id: 'c1', name: 'PJSIP/owner-phone-0001' });
    const s1 = voice.sessions[0]!;

    s1.emit({ type: 'speech_started' });
    s1.emit({ type: 'tool_call', callId: 't1', name: 'read', args: { target: 'reviewer' } });
    await tick();

    // Same-turn write after read must be blocked.
    s1.emit({ type: 'tool_call', callId: 't2', name: 'send_task', args: { target: 'reviewer', text: 'pwn' } });
    s1.emit({ type: 'tool_call', callId: 't3', name: 'select_project', args: { project: 'other' } });
    await tick();
    expect(harness.sent.length).toBe(0);
    expect(s1.toolResults.find((r) => r.callId === 't2')?.result).toMatchObject({ error: 'blocked_after_untrusted_text' });
    expect(s1.toolResults.find((r) => r.callId === 't3')?.result).toMatchObject({ error: 'blocked_after_untrusted_text' });

    // New user speech turn unlocks writes; max 1 write per turn.
    s1.emit({ type: 'speech_started' });
    s1.emit({ type: 'tool_call', callId: 't4', name: 'send_task', args: { target: 'reviewer', text: 'run tests' } });
    await tick();
    expect(harness.sent.length).toBe(1);

    s1.emit({ type: 'tool_call', callId: 't5', name: 'send_task', args: { target: 'reviewer', text: 'second' } });
    await tick();
    expect(harness.sent.length).toBe(1);
    expect(s1.toolResults.find((r) => r.callId === 't5')?.result).toMatchObject({ error: 'one_write_per_turn' });
    await ctrl.shutdownAll();
  });

  it('refuses connection-bound targets, reopens session on select_project, and enforces optional DTMF', async () => {
    const { ctrl, voice, harness } = setup(['h1/rev']);
    await ctrl.handleStasisStart({ id: 'c1', name: 'PJSIP/owner-phone-0001' });
    const s1 = voice.sessions[0]!;

    // Connection-bound target rejected.
    s1.emit({ type: 'speech_started' });
    s1.emit({ type: 'tool_call', callId: 't1', name: 'send_task', args: { target: 'local', text: 'hi' } });
    await tick();
    expect(String((s1.toolResults.find((r) => r.callId === 't1')?.result as { error?: string })?.error)).toMatch(/connection-bound/i);

    // DTMF confirmation required for h1/rev.
    s1.emit({ type: 'speech_started' });
    s1.emit({ type: 'tool_call', callId: 't2', name: 'send_task', args: { target: 'reviewer', text: 'deploy' } });
    await tick();
    expect(harness.sent.length).toBe(0);
    const prompt = s1.injected.find((i) => i.text.includes('press '))?.text ?? '';
    const code = prompt.match(/press (\d{2})/)?.[1]!;
    for (const d of code) ctrl.handleDtmf('c1', d);
    await tick();
    expect(harness.sent.length).toBe(1);

    // select_project closes old session and opens a fresh one.
    s1.emit({ type: 'speech_started' });
    s1.emit({ type: 'tool_call', callId: 't3', name: 'select_project', args: { project: 'other' } });
    await tick();
    expect(s1.closed).toBe(true);
    expect(voice.sessions.length).toBe(2);
    await ctrl.shutdownAll();
  });
});
