import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FakeAsterisk, FakeOpenAiRealtime, waitFor } from './helpers.js';

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
    s.on('error', reject);
  });
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

const DIST_INDEX = path.resolve('dist/index.js');

describe('Gateway black-box E2E (real compiled dist/index.js + TCP/HTTP/WS)', () => {
  it('runs startup orphan sweep, rejects intruder/overflow, loops PCM audio, enforces barge-in & turn guard + DTMF, and keeps state on hangup', async () => {
    expect(fs.existsSync(DIST_INDEX)).toBe(true);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orcaster-e2e-'));
    cleanups.push(async () => fs.rmSync(dir, { recursive: true, force: true }));

    const mediaPort = await freePort();
    const healthPort = await freePort();
    const openai = new FakeOpenAiRealtime();
    const openaiPort = await openai.start();
    cleanups.push(() => openai.stop());

    const asterisk = new FakeAsterisk(`ws://127.0.0.1:${mediaPort}`, 'orcaster', 'ari-pass', 'media-sec');
    asterisk.orphans = [{ id: 'orphan-1', name: 'WebSocket/orcaster/old' }];
    const ariPort = await asterisk.start();
    cleanups.push(() => asterisk.stop());

    const configPath = path.join(dir, 'config.yaml');
    const dataDir = path.join(dir, 'data');
    fs.writeFileSync(
      configPath,
      [
        'sip:',
        '  bind_address: "127.0.0.1"',
        '  allowed_endpoints: ["owner-phone"]',
        '  max_concurrent_calls: 1',
        'asterisk:',
        `  ari_url: "http://127.0.0.1:${ariPort}"`,
        '  ari_app: "orcaster"',
        '  ari_username: "orcaster"',
        '  media_ws_host: "127.0.0.1"',
        `  media_ws_port: ${mediaPort}`,
        '  media_ws_client_id: "orcaster_media_ws"',
        `  media_ws_uri: "ws://127.0.0.1:${mediaPort}"`,
        'voice:',
        '  provider: "openai-ws"',
        '  model: "gpt-realtime"',
        `  base_url: "ws://127.0.0.1:${openaiPort}/v1/realtime"`,
        'harnesses:',
        '  - id: "m1"',
        '    type: "mock"',
        '    allowed_projects: ["app"]',
        'security:',
        '  confirm_dtmf_targets: ["m1/reviewer"]',
      ].join('\n'),
    );

    const logs: string[] = [];
    const child: ChildProcess = spawn(process.execPath, [DIST_INDEX], {
      env: {
        ...process.env,
        ORCASTER_CONFIG: configPath,
        ORCASTER_DATA_DIR: dataDir,
        ORCASTER_HEALTH_PORT: String(healthPort),
        ASTERISK_ARI_PASSWORD: 'ari-pass',
        ASTERISK_MEDIA_WS_SECRET: 'media-sec',
        SIP_PASSWORD_OWNER_PHONE: 'sip-pass',
        OPENAI_API_KEY: 'sk-e2e-test-key-1234567890',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout?.on('data', (d) => logs.push(d.toString('utf8')));
    child.stderr?.on('data', (d) => logs.push(d.toString('utf8')));
    cleanups.push(async () => {
      if (child.exitCode === null) {
        child.kill();
        await new Promise<void>((r) => child.once('exit', () => r()));
      }
    });

    // Wait for health endpoint + startup orphan sweep.
    let healthOk = false;
    await waitFor(() => healthOk || logs.some((l) => l.includes('listening on localhost health endpoint')), 5_000, 'gateway start');
    const h0 = (await (await fetch(`http://127.0.0.1:${healthPort}/health`)).json()) as { ok: boolean; activeCalls: number };
    expect(h0.ok).toBe(true);
    expect(h0.activeCalls).toBe(0);
    await waitFor(() => asterisk.requests.some((r) => r.method === 'DELETE' && r.url.includes('/ari/channels/orphan-1')), 3_000, 'orphan sweep');

    // Unauthorized caller rejected without opening OpenAI WS.
    asterisk.emitAri({ type: 'StasisStart', channel: { id: 'bad-1', name: 'PJSIP/intruder-0001' } });
    await waitFor(() => asterisk.requests.some((r) => r.method === 'DELETE' && r.url.includes('/ari/channels/bad-1')), 3_000, 'intruder hangup');
    expect(openai.connections.length).toBe(0);

    // Authorized caller admitted.
    asterisk.emitAri({ type: 'StasisStart', channel: { id: 'call-1', name: 'PJSIP/owner-phone-0001' } });
    await waitFor(() => openai.connections.length === 1 && asterisk.mediaSockets.size === 1, 5_000, 'voice + media connected');

    const h1 = (await (await fetch(`http://127.0.0.1:${healthPort}/health`)).json()) as { activeCalls: number };
    expect(h1.activeCalls).toBe(1);

    // Concurrent call rejected as busy.
    asterisk.emitAri({ type: 'StasisStart', channel: { id: 'call-2', name: 'PJSIP/owner-phone-0002' } });
    await waitFor(() => asterisk.requests.some((r) => r.method === 'DELETE' && r.url.includes('/ari/channels/call-2') && r.url.includes('busy')), 3_000, 'busy reject');

    // Connect chime (15 x 960 bytes = 300 ms) is sent once the voice session opens.
    const [mediaId, mediaWs] = [...asterisk.mediaSockets.entries()][0]!;
    await waitFor(() => (asterisk.mediaInboundAudio.get(mediaId)?.length ?? 0) === 15, 3_000, 'connect chime');
    const chimeCount = asterisk.mediaInboundAudio.get(mediaId)!.length;

    // Bidirectional PCM16 audio round-trip.
    mediaWs.send(Buffer.from([1, 2, 3, 4, 5, 6]));
    await waitFor(() => openai.messages.some((m) => m.type === 'input_audio_buffer.append'), 3_000, 'uplink audio');
    const up = openai.messages.find((m) => m.type === 'input_audio_buffer.append')!;
    expect(Buffer.from(String(up.audio), 'base64')).toEqual(Buffer.from([1, 2, 3, 4, 5, 6]));

    const bigPcm = Buffer.alloc(24_000, 0x2a);
    openai.latest().send(JSON.stringify({ type: 'response.output_audio.delta', item_id: 'itm-1', delta: bigPcm.toString('base64') }));
    await waitFor(() => (asterisk.mediaInboundAudio.get(mediaId)?.length ?? 0) === chimeCount + 25, 3_000, 'downlink audio');
    const frames = asterisk.mediaInboundAudio.get(mediaId)!.slice(chimeCount);
    expect(frames.every((f) => f.byteLength === 960)).toBe(true);
    expect(Buffer.concat(frames)).toEqual(bigPcm);

    // Barge-in across the wire.
    openai.latest().send(JSON.stringify({ type: 'input_audio_buffer.speech_started' }));
    await waitFor(() => asterisk.mediaTextCommands.get(mediaId)?.includes('FLUSH_MEDIA') ?? false, 3_000, 'FLUSH_MEDIA');
    await waitFor(() => openai.messages.some((m) => m.type === 'conversation.item.truncate' && m.item_id === 'itm-1'), 3_000, 'truncate');

    // Same-turn read -> send_task blocked.
    openai.latest().send(JSON.stringify({ type: 'response.function_call_arguments.done', call_id: 'fc-r', name: 'read', arguments: '{"target":"reviewer"}' }));
    await waitFor(() => openai.messages.some((m) => (m.item as { call_id?: string } | undefined)?.call_id === 'fc-r'), 3_000, 'read result');
    openai.latest().send(JSON.stringify({ type: 'response.function_call_arguments.done', call_id: 'fc-w1', name: 'send_task', arguments: '{"target":"reviewer","text":"injected"}' }));
    await waitFor(() => openai.messages.some((m) => (m.item as { call_id?: string } | undefined)?.call_id === 'fc-w1'), 3_000, 'blocked write');
    const blocked = openai.messages.find((m) => (m.item as { call_id?: string } | undefined)?.call_id === 'fc-w1')!;
    expect(String((blocked.item as { output?: string }).output)).toContain('blocked_after_untrusted_text');

    // New user speech turn -> send_task -> DTMF confirmation via ARI -> persisted to state.json.
    openai.latest().send(JSON.stringify({ type: 'input_audio_buffer.speech_started' }));
    openai.latest().send(JSON.stringify({ type: 'response.function_call_arguments.done', call_id: 'fc-w2', name: 'send_task', arguments: '{"target":"reviewer","text":"run tests"}' }));
    await waitFor(
      () => openai.messages.some((m) => JSON.stringify(m).includes('press ') && JSON.stringify(m).includes('m1/reviewer')),
      3_000,
      'DTMF prompt',
    );
    const dtmfMsg = openai.messages.find((m) => JSON.stringify(m).includes('press ') && JSON.stringify(m).includes('m1/reviewer'))!;
    const code = JSON.stringify(dtmfMsg).match(/press (\d{2})/)?.[1]!;
    for (const digit of code) {
      asterisk.emitAri({ type: 'ChannelDtmfReceived', channel: { id: 'call-1', name: 'PJSIP/owner-phone-0001' }, digit });
    }
    await waitFor(() => openai.messages.some((m) => (m.item as { call_id?: string } | undefined)?.call_id === 'fc-w2'), 3_000, 'send_task result');

    // Hangup tears down bridge and leaves persisted dispatch intact.
    asterisk.emitAri({ type: 'StasisEnd', channel: { id: 'call-1', name: 'PJSIP/owner-phone-0001' } });
    await waitFor(() => asterisk.requests.some((r) => r.method === 'DELETE' && r.url.startsWith('/ari/bridges/')), 3_000, 'bridge destroy');

    const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8')) as { dispatches: Array<{ status: string; targetId: string }> };
    expect(saved.dispatches.some((d) => d.targetId === 'm1/reviewer' && d.status === 'sent')).toBe(true);
    // Secrets never leaked into stdout logs.
    expect(logs.join('')).not.toContain('sk-e2e-test-key');
  });

  it('fails closed on corrupt state.json at startup', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orcaster-corrupt-'));
    cleanups.push(async () => fs.rmSync(dir, { recursive: true, force: true }));
    const dataDir = path.join(dir, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'state.json'), '{broken', 'utf8');
    const configPath = path.join(dir, 'config.yaml');
    fs.writeFileSync(configPath, 'sip:\n  bind_address: "127.0.0.1"\n  allowed_endpoints: ["p"]\nasterisk: {}\nvoice:\n  provider: "mock"\n  model: "m"\n');

    const child = spawn(process.execPath, [DIST_INDEX], {
      env: {
        ...process.env,
        ORCASTER_CONFIG: configPath,
        ORCASTER_DATA_DIR: dataDir,
        ASTERISK_ARI_PASSWORD: 'a',
        ASTERISK_MEDIA_WS_SECRET: 'b',
        SIP_PASSWORD_P: 'c',
      },
      stdio: 'ignore',
    });
    const code = await new Promise<number | null>((r) => child.once('exit', r));
    expect(code).not.toBe(0);
  });

  it('converts a persisted pending dispatch to unknown across process restart without re-sending', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orcaster-recover-'));
    cleanups.push(async () => fs.rmSync(dir, { recursive: true, force: true }));
    const dataDir = path.join(dir, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, 'state.json'),
      JSON.stringify({
        schemaVersion: 1,
        dispatches: [
          {
            id: 'd-1',
            targetId: 'm1/reviewer',
            idempotencyKey: 'k-1',
            summary: 'mid-crash task',
            status: 'pending',
            reported: false,
            createdAt: '2026-01-01T00:00:00Z',
            updatedAt: '2026-01-01T00:00:00Z',
          },
        ],
      }),
    );

    const mediaPort = await freePort();
    const healthPort = await freePort();
    const asterisk = new FakeAsterisk(`ws://127.0.0.1:${mediaPort}`, 'orcaster', 'a', 'b');
    const ariPort = await asterisk.start();
    cleanups.push(() => asterisk.stop());

    const configPath = path.join(dir, 'config.yaml');
    fs.writeFileSync(
      configPath,
      [
        'sip:',
        '  bind_address: "127.0.0.1"',
        '  allowed_endpoints: ["p"]',
        'asterisk:',
        `  ari_url: "http://127.0.0.1:${ariPort}"`,
        `  media_ws_port: ${mediaPort}`,
        'voice:',
        '  provider: "mock"',
        '  model: "m"',
      ].join('\n'),
    );

    const child = spawn(process.execPath, [DIST_INDEX], {
      env: {
        ...process.env,
        ORCASTER_CONFIG: configPath,
        ORCASTER_DATA_DIR: dataDir,
        ORCASTER_HEALTH_PORT: String(healthPort),
        ASTERISK_ARI_PASSWORD: 'a',
        ASTERISK_MEDIA_WS_SECRET: 'b',
        SIP_PASSWORD_P: 'c',
      },
      stdio: 'ignore',
    });
    cleanups.push(async () => {
      if (child.exitCode === null) {
        child.kill();
        await new Promise<void>((r) => child.once('exit', () => r()));
      }
    });

    await waitFor(() => {
      const st = JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8')) as { dispatches: Array<{ status: string }> };
      return st.dispatches[0]?.status === 'unknown';
    }, 5_000, 'pending -> unknown recovery');
    const st = JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8')) as { dispatches: Array<{ status: string; reason?: string }> };
    expect(st.dispatches).toHaveLength(1);
    expect(st.dispatches[0]?.reason).toBe('gateway_restarted_mid_dispatch');
  }, 15_000);
});
