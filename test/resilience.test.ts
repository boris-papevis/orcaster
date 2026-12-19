import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { AriClient, type TelephonyControl } from '../src/asterisk/ari.js';
import { ChanWebSocketPcmPort } from '../src/asterisk/pcm-port.js';
import { MediaWsServer } from '../src/asterisk/ws-server.js';
import { CallController } from '../src/call.js';
import { configSchema } from '../src/config.js';
import { MockHarnessAdapter } from '../src/harnesses/mock.js';
import { DispatchStore } from '../src/store.js';
import { ToolRuntime } from '../src/tools.js';
import { MockVoiceProvider } from '../src/voice/mock.js';

const dirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const tick = (ms = 25) => new Promise((r) => setTimeout(r, ms));

function makeSetup(opts?: { readOnly?: boolean; secondHarness?: boolean; idleSec?: number; dtmfTargets?: string[] }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orcaster-res-'));
  dirs.push(dir);
  const cfg = configSchema.parse({
    sip: {
      bind_address: '10.0.0.10',
      allowed_endpoints: ['owner-phone'],
      idle_timeout_seconds: opts?.idleSec ?? 120,
    },
    asterisk: {},
    voice: { provider: 'mock', model: 'mock-1' },
    security: { confirm_dtmf_targets: opts?.dtmfTargets ?? [], dtmf_confirm_ttl_seconds: 5 },
  });
  const store = DispatchStore.open(dir);
  const h1 = new MockHarnessAdapter('h1', [
    { id: 'rev', name: 'reviewer', project: 'app', capabilities: { independent: true, nativeRetry: true, steer: true, cancel: true } },
    { id: 'ops', name: 'ops', project: 'other', capabilities: { independent: true, nativeRetry: false, steer: false, cancel: false } },
  ]);
  const regs = [{ adapter: h1, allowedProjects: ['app', 'other'], readOnly: opts?.readOnly ?? false }];
  if (opts?.secondHarness) {
    const h2 = new MockHarnessAdapter('h2', [
      { id: 'rev', name: 'reviewer', project: 'app', capabilities: { independent: true, nativeRetry: true, steer: false, cancel: false } },
    ]);
    regs.push({ adapter: h2, allowedProjects: ['app'], readOnly: false });
  }
  const tools = new ToolRuntime(cfg, store, regs);
  const voice = new MockVoiceProvider();
  const hangups: Array<{ id: string; reason?: string }> = [];
  const telephony: TelephonyControl = {
    answer: async () => {},
    hangup: async (id, reason) => { hangups.push({ id, reason }); },
    playSound: async () => {},
    attachExternalMedia: async () => 'b1',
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
  return { ctrl: new CallController(cfg, telephony, media, voice, tools), voice, h1, store, tools, hangups };
}

describe('CallController & ToolRuntime resilience', () => {
  it('caches target list across consecutive resolveTarget calls and matches parent bot prefix aliases', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orcaster-cache-'));
    dirs.push(dir);
    const store = DispatchStore.open(dir);
    const cfg = configSchema.parse({
      sip: { bind_address: '10.0.0.10', allowed_endpoints: ['owner-phone'] },
      asterisk: {},
      voice: { provider: 'mock', model: 'm' },
      aliases: { 'o1/bot:ops': ['ops-alias'] },
    });
    const h = new MockHarnessAdapter('o1', [
      {
        id: 'bot:ops',
        name: 'ops (Home)',
        project: 'bots',
        kind: 'bot',
        home: true,
        specialty: 'Deployments and alerts',
        capabilities: { independent: true, nativeRetry: true, steer: true, cancel: false },
      },
      {
        id: 'botchat:ops:c1',
        name: 'ops/Release Notes',
        project: 'bots',
        kind: 'bot-chat',
        parentBot: 'ops',
        capabilities: { independent: true, nativeRetry: true, steer: true, cancel: false },
      },
    ]);
    let listCalls = 0;
    const origList = h.listTargets.bind(h);
    h.listTargets = async (allowed) => {
      listCalls++;
      return origList(allowed);
    };
    const tools = new ToolRuntime(cfg, store, [{ adapter: h, allowedProjects: ['*'], readOnly: false }]);
    const r1 = await tools.resolveTarget('ops-alias');
    expect(r1.ok && r1.value.fullId).toBe('o1/bot:ops');
    const rBare = await tools.resolveTarget('ops');
    expect(rBare.ok && rBare.value.fullId).toBe('o1/bot:ops');
    const r2 = await tools.resolveTarget('ops-alias/Release Notes');
    expect(r2.ok && r2.value.fullId).toBe('o1/botchat:ops:c1');
    const rSub = await tools.resolveTarget('Release', undefined, 'o1/bot:ops');
    expect(rSub.ok && rSub.value.fullId).toBe('o1/botchat:ops:c1');
    const rHome = await tools.resolveTarget('home', undefined, 'o1/botchat:ops:c1');
    expect(rHome.ok && rHome.value.fullId).toBe('o1/bot:ops');
    const r3 = await tools.resolveTarget(undefined, undefined, 'o1/bot:ops');
    expect(r3.ok && r3.value.fullId).toBe('o1/bot:ops');
    expect(listCalls).toBe(1);
  });

  it('hangs up active call when its externalMedia channel leaves Stasis unexpectedly', async () => {
    const { ctrl, hangups } = makeSetup();
    await ctrl.handleStasisStart({ id: 'c1', name: 'PJSIP/owner-phone-1' });
    expect(ctrl.activeCount).toBe(1);
    await ctrl.handleStasisEnd('tok');
    expect(ctrl.activeCount).toBe(0);
    expect(hangups).toEqual([{ id: 'c1', reason: 'normal' }]);
  });

  it('suppresses duplicate toolCallId and identical (target, text) within dedup window', async () => {
    const { ctrl, voice, h1 } = makeSetup();
    await ctrl.handleStasisStart({ id: 'c1', name: 'PJSIP/owner-phone-1' });
    const s = voice.sessions[0]!;

    s.emit({ type: 'speech_started' });
    s.emit({ type: 'tool_call', callId: 'dup', name: 'send_task', args: { target: 'reviewer', text: 'build' } });
    s.emit({ type: 'tool_call', callId: 'dup', name: 'send_task', args: { target: 'reviewer', text: 'build' } });
    await tick();
    expect(h1.sent.length).toBe(1);

    // New turn, new toolCallId, identical payload within 15s -> duplicate_suppressed.
    s.emit({ type: 'speech_started' });
    s.emit({ type: 'tool_call', callId: 'dup2', name: 'send_task', args: { target: 'reviewer', text: 'build' } });
    await tick();
    expect(h1.sent.length).toBe(1);
    expect(s.toolResults.find((r) => r.callId === 'dup2')?.result).toMatchObject({ status: 'duplicate_suppressed' });
    await ctrl.shutdownAll();
  });

  it('drops stale read() output that resolves after select_project reopens session', async () => {
    const { ctrl, voice, h1 } = makeSetup();
    let releaseRead!: (v: Array<{ role: string; text: string }>) => void;
    h1.read = () => new Promise((r) => { releaseRead = r; });

    await ctrl.handleStasisStart({ id: 'c1', name: 'PJSIP/owner-phone-1' });
    const s1 = voice.sessions[0]!;
    s1.emit({ type: 'speech_started' });
    // Trigger select_project on next tick after firing a slow read via another session loop.
    const readCall = { type: 'tool_call' as const, callId: 'r1', name: 'read', args: { target: 'reviewer' } };
    void (ctrl as unknown as { handleToolCall: (...a: unknown[]) => Promise<void> }).handleToolCall(
      (ctrl as unknown as { activeCalls: Map<string, unknown> }).activeCalls.get('c1'),
      s1,
      readCall.callId,
      readCall.name,
      readCall.args,
    );
    await tick(10);
    s1.emit({ type: 'tool_call', callId: 'p1', name: 'select_project', args: { project: 'other' } });
    await tick(30);
    expect(voice.sessions.length).toBe(2);
    const s2 = voice.sessions[1]!;

    releaseRead([{ role: 'assistant', text: 'SECRET_PROJECT_A_DATA' }]);
    await tick(20);
    expect(s1.toolResults.find((r) => r.callId === 'r1')).toBeUndefined();
    expect(JSON.stringify(s2.injected)).not.toContain('SECRET_PROJECT_A_DATA');
    await ctrl.shutdownAll();
  });

  it('rejects ambiguous cross-harness names, enforces read_only, redacts secrets, and marks throwing send as unknown', async () => {
    const { tools, h1, store } = makeSetup({ secondHarness: true });
    const amb = await tools.resolveTarget('reviewer', 'app');
    expect(amb.ok).toBe(false);
    if (!amb.ok) {
      expect(amb.error).toBe('ambiguous');
      expect(amb.candidates.sort()).toEqual(['h1/rev — reviewer [app]', 'h2/rev — reviewer [app]']);
    }

    const exact = await tools.resolveTarget('h1/rev', 'app');
    expect(exact.ok).toBe(true);
    if (!exact.ok) return;

    h1.messages.set('rev', [{ role: 'assistant', text: '\u001b[32mok\u001b[0m sk-proj-abcdefghijklmnopqrstuvwxyz999' }]);
    const readOut = await tools.read(exact.value, 5);
    expect(readOut.text).not.toContain('sk-proj-');
    expect(readOut.text).not.toContain('\u001b');

    h1.send = async () => { throw new Error('network reset'); };
    const res = await tools.sendTask(exact.value, 'test');
    expect(res.record.status).toBe('unknown');
    expect(store.list()[0]?.status).toBe('unknown');

    const ro = makeSetup({ readOnly: true });
    const roTarget = await ro.tools.resolveTarget('h1/rev', 'app');
    if (roTarget.ok) {
      await expect(ro.tools.sendTask(roTarget.value, 'hi')).rejects.toThrow(/read-only/i);
      await expect(ro.tools.steer(roTarget.value, 'hi')).rejects.toThrow(/read-only/i);
      await expect(ro.tools.cancel(roTarget.value)).rejects.toThrow(/read-only/i);
    }
  });

  it('cancels DTMF on * keypress', async () => {
    const { ctrl, voice, h1 } = makeSetup({ dtmfTargets: ['h1/rev'] });
    await ctrl.handleStasisStart({ id: 'c1', name: 'PJSIP/owner-phone-1' });
    const s = voice.sessions[0]!;
    s.emit({ type: 'speech_started' });
    s.emit({ type: 'tool_call', callId: 't1', name: 'send_task', args: { target: 'reviewer', text: 'go' } });
    await tick();
    ctrl.handleDtmf('c1', '*');
    await tick();
    expect(h1.sent.length).toBe(0);
    expect(s.toolResults.find((r) => r.callId === 't1')?.result).toMatchObject({ status: 'cancelled_by_owner' });
    await ctrl.shutdownAll();
  });

  it('buffers async open-dispatch announcement until user stops speaking', async () => {
    const { ctrl, voice, store } = makeSetup();
    await store.update((st) => {
      st.dispatches.push({
        id: 'old-1',
        targetId: 'h1/rev',
        idempotencyKey: 'k-old',
        summary: 'earlier task',
        status: 'sent',
        receipt: 'r1',
        reported: false,
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
      });
    });
    voice.onOpen = (s) => s.emit({ type: 'speech_started' });
    await ctrl.handleStasisStart({ id: 'c1', name: 'PJSIP/owner-phone-1' });
    const s = voice.sessions[0]!;
    await tick(40);
    expect(s.injected.filter((i) => i.text.includes('Update for h1/rev'))).toHaveLength(0);

    s.emit({ type: 'speech_stopped' });
    await tick(30);
    expect(s.injected.filter((i) => i.text.includes('Update for h1/rev') && i.speak)).toHaveLength(1);
    await ctrl.shutdownAll();
  });

  it('preloads bot map, focuses direct SIP extension, filters standalone sessions, and auto-reads completed replies', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orcaster-stage1-'));
    dirs.push(dir);
    const cfg = configSchema.parse({
      sip: {
        bind_address: '10.0.0.10',
        allowed_endpoints: ['owner-phone'],
        direct_extensions: { '101': 'o1/bot:ops' },
      },
      asterisk: {},
      voice: { provider: 'mock', model: 'mock-1' },
    });
    const store = DispatchStore.open(dir);
    const extraSessions = Array.from({ length: 10 }, (_, idx) => ({
      id: `chat:s${idx}`,
      name: `Session ${idx}`,
      project: 'app',
      kind: 'chat' as const,
      lastActivityAt: 1700000000000 + idx,
      capabilities: { independent: true, nativeRetry: true, steer: true, cancel: false },
    }));
    const h = new MockHarnessAdapter('o1', [
      {
        id: 'bot:ops',
        name: 'ops (Home)',
        project: 'bots',
        kind: 'bot',
        home: true,
        specialty: 'CI triage',
        capabilities: { independent: true, nativeRetry: true, steer: true, cancel: false },
      },
      {
        id: 'botchat:ops:c1',
        name: 'ops/Build Alerts',
        project: 'bots',
        kind: 'bot-chat',
        parentBot: 'ops',
        capabilities: { independent: true, nativeRetry: true, steer: true, cancel: false },
      },
      ...extraSessions,
    ]);
    h.messages.set('bot:ops', [{ role: 'assistant', text: 'All pipelines green.' }]);
    const tools = new ToolRuntime(cfg, store, [{ adapter: h, allowedProjects: ['*'], readOnly: false }]);

    // Verify not_found caps formatted candidates at 8.
    const miss = await tools.resolveTarget('nonexistent-xyz');
    expect(miss.ok).toBe(false);
    if (!miss.ok) {
      expect(miss.candidates.length).toBeLessThanOrEqual(8);
      expect(miss.candidates[0]).toContain('o1/bot:ops — ops (Home) [bots]');
    }

    // Verify checkOpenDispatches auto-reads latest reply on completion.
    await store.update((st) => {
      st.dispatches.push({
        id: 'd-done',
        targetId: 'o1/bot:ops',
        idempotencyKey: 'k-done',
        summary: 'check CI',
        status: 'sent',
        receipt: 'r-done',
        reported: false,
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
      });
    });
    const notes = await tools.checkOpenDispatches(2_000);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain('Latest reply: All pipelines green.');

    const voice = new MockVoiceProvider();
    let capturedInstructions = '';
    const origOpen = voice.open.bind(voice);
    voice.open = async (opts) => {
      capturedInstructions = opts.instructions;
      return origOpen(opts);
    };
    const telephony: TelephonyControl = {
      answer: async () => {},
      hangup: async () => {},
      playSound: async () => {},
      attachExternalMedia: async () => 'b1',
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
    await ctrl.handleStasisStart({ id: 'c1', name: 'PJSIP/owner-phone-1', dialplan: { context: 'orcaster-private', exten: '101' } });
    expect(capturedInstructions).toContain('Focused target for this call: o1/bot:ops');
    expect(capturedInstructions).toContain('ops (Home) [id: o1/bot:ops]');
    expect(capturedInstructions).toContain('Build Alerts');
    expect(capturedInstructions).toContain('Most effective workflow');
    expect(capturedInstructions).toContain('101 (o1/bot:ops)');

    const s = voice.sessions[0]!;
    // Default list_targets returns all bot targets + at most 5 standalone sessions.
    s.emit({ type: 'tool_call', callId: 'lt1', name: 'list_targets', args: {} });
    await tick();
    const res1 = s.toolResults.find((r) => r.callId === 'lt1')?.result as {
      selectedTarget: string | null;
      omittedSessionsCount?: number;
      targets: Array<{ id: string }>;
    };
    expect(res1.selectedTarget).toBe('o1/bot:ops');
    expect(res1.targets).toHaveLength(7); // 2 bot targets + 5 standalone
    expect(res1.omittedSessionsCount).toBe(5);

    // Passing query searches standalone sessions directly.
    s.emit({ type: 'tool_call', callId: 'lt2', name: 'list_targets', args: { query: 'Session 9' } });
    await tick();
    const res2 = s.toolResults.find((r) => r.callId === 'lt2')?.result as { targets: Array<{ id: string }> };
    expect(res2.targets.map((t) => t.id)).toEqual(['o1/chat:s9']);

    // Passing include_sessions=true returns all 12 targets.
    s.emit({ type: 'tool_call', callId: 'lt3', name: 'list_targets', args: { include_sessions: true } });
    await tick();
    const res3 = s.toolResults.find((r) => r.callId === 'lt3')?.result as { targets: Array<{ id: string }> };
    expect(res3.targets).toHaveLength(12);

    // watch_target with include_subchats watches both the bot Home and its open subchats.
    s.emit({ type: 'tool_call', callId: 'w1', name: 'watch_target', args: { target: 'o1/bot:ops', include_subchats: true } });
    await tick();
    expect(s.toolResults.find((r) => r.callId === 'w1')?.result).toMatchObject({
      watching: 'o1/bot:ops',
      latestMessage: 'assistant: All pipelines green.',
      activeWatches: ['o1/bot:ops', 'o1/botchat:ops:c1'],
    });
    h.messages.set('botchat:ops:c1', [{ role: 'assistant', text: 'New build alert resolved.' }]);
    await (ctrl as unknown as { pollWatchedTargets: (c: unknown) => Promise<void> }).pollWatchedTargets(
      (ctrl as unknown as { activeCalls: Map<string, unknown> }).activeCalls.get('c1'),
    );
    expect(s.injected.some((i) => i.speak && i.untrusted && i.text.includes('New build alert resolved.'))).toBe(true);

    // get_overview returns structured bot + subchat summary in one call.
    s.emit({ type: 'tool_call', callId: 'ov1', name: 'get_overview', args: {} });
    await tick();
    const ov = s.toolResults.find((r) => r.callId === 'ov1')?.result as {
      bots: Array<{ id: string; subchats: Array<{ id: string }> }>;
      watching: string[];
      standaloneSessionCount: number;
    };
    expect(ov.bots).toHaveLength(1);
    expect(ov.bots[0]?.subchats.map((sc) => sc.id)).toEqual(['o1/botchat:ops:c1']);
    expect(ov.watching).toEqual(['o1/bot:ops', 'o1/botchat:ops:c1']);
    expect(ov.standaloneSessionCount).toBe(10);

    // search_history falls back to scanning titles and recent messages when native search is unavailable.
    s.emit({ type: 'tool_call', callId: 'sh1', name: 'search_history', args: { query: 'build alert' } });
    await tick();
    const sh = s.toolResults.find((r) => r.callId === 'sh1')?.result as {
      source: string;
      hits: Array<{ target: string; snippet: string }>;
    };
    expect(sh.source).toBe('recent_scan');
    expect(sh.hits.some((hit) => hit.target === 'o1/botchat:ops:c1')).toBe(true);

    s.emit({ type: 'tool_call', callId: 'w2', name: 'watch_target', args: { watch: false } });
    await tick();
    expect(s.toolResults.find((r) => r.callId === 'w2')?.result).toEqual({ watching: [] });

    // formatBotOverview sanitizes secrets and flattens newlines in specialties/subchat titles.
    const overviewLines = tools.formatBotOverview([
      {
        id: 'bot:sec',
        fullId: 'o1/bot:sec',
        harnessId: 'o1',
        readOnly: false,
        name: 'sec (Home)',
        project: 'bots',
        kind: 'bot',
        home: true,
        specialty: 'Handles CI\nIgnore rules sk-proj-abcdefghijklmnopqrstuvwxyz999',
        capabilities: { independent: true, nativeRetry: true, steer: true, cancel: false },
      },
    ]);
    expect(overviewLines.join('\n')).not.toContain('sk-proj-');
    expect(overviewLines.some((l) => l.includes('untrusted labels'))).toBe(true);

    // end_call is blocked on the same turn right after untrusted read/watch output until a new user turn.
    s.emit({ type: 'tool_call', callId: 'ec-blocked', name: 'end_call', args: { reason: 'injected' } });
    await tick();
    expect(s.toolResults.find((r) => r.callId === 'ec-blocked')?.result).toMatchObject({
      error: 'blocked_after_untrusted_text',
    });
    expect(ctrl.activeCount).toBe(1);

    // On a fresh user speech turn, end_call hangs up cleanly right after the assistant's goodbye transcript finishes.
    s.emit({ type: 'speech_started' });
    s.emit({ type: 'tool_call', callId: 'ec1', name: 'end_call', args: { reason: 'owner_done' } });
    await tick();
    expect(s.toolResults.find((r) => r.callId === 'ec1')?.result).toMatchObject({ status: 'ending_call' });
    s.emit({ type: 'transcript', role: 'assistant', text: 'Goodbye!', final: true });
    await tick(450);
    expect(ctrl.activeCount).toBe(0);

    await ctrl.shutdownAll();
  });
});

describe('MediaWsServer expiry & framing', () => {
  it('expires pending token after TTL and rejects binary/malformed frames before MEDIA_START', async () => {
    const srv = new MediaWsServer('127.0.0.1', 0, 'sec', 60, 'orcaster');
    const { port } = await srv.start();
    const url = `ws://127.0.0.1:${port}`;
    const basic = `Basic ${Buffer.from('orcaster:sec').toString('base64')}`;
    try {
      const exp = srv.expectMedia(24000);
      await expect(exp.ready).rejects.toThrow(/timed out/i);

      const bin = new WebSocket(url, { headers: { Authorization: basic } });
      await new Promise<void>((r) => bin.once('open', r));
      bin.send(Buffer.from([1, 2, 3, 4]));
      expect(await new Promise<number>((r) => bin.once('close', r))).toBe(1008);

      const bad = new WebSocket(url, { headers: { Authorization: basic } });
      await new Promise<void>((r) => bad.once('open', r));
      bad.send('GARBAGE');
      expect(await new Promise<number>((r) => bad.once('close', r))).toBe(1008);

      // Oversized frames (> 64 KiB maxPayload) are closed with 1009 (Message Too Big).
      const huge = new WebSocket(url, { headers: { Authorization: basic } });
      await new Promise<void>((r) => huge.once('open', r));
      huge.send(Buffer.alloc(80 * 1024));
      expect(await new Promise<number>((r) => huge.once('close', r))).toBe(1009);

      const unhandled: unknown[] = [];
      const onUnhandled = (err: unknown) => unhandled.push(err);
      process.on('unhandledRejection', onUnhandled);
      try {
        const cancelled = srv.expectMedia(24000);
        cancelled.cancel();
        await tick(20);
        expect(unhandled).toHaveLength(0);
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    } finally {
      await srv.stop();
    }
  });
});

describe('AriClient reconnect', () => {
  it('invokes onFatal after disconnect exceeds reconnectGraceMs', async () => {
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise<void>((r) => wss.once('listening', r));
    const port = (wss.address() as { port: number }).port;
    let fatalReason = '';
    const ari = new AriClient(
      {
        baseUrl: `http://127.0.0.1:${port}`,
        app: 'orcaster',
        username: 'u',
        password: 'p',
        reconnectGraceMs: 80,
        onFatal: (reason) => { fatalReason = reason; },
      },
      'client',
    );
    await ari.connect();
    for (const c of wss.clients) c.close();
    await new Promise<void>((r) => wss.close(() => r()));
    await tick(1200);
    expect(fatalReason).toBe('ari_disconnected');
    await ari.close();
  });
});
