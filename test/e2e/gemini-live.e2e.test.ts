import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { FakeAsterisk, waitFor } from './helpers.js';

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

describe('Gateway Gemini Live E2E (slin16 + 24->16 resampling + goAway seamless reopen)', () => {
  it('negotiates slin16, loops audio, handles goAway session resumption without dropping call, and executes tools', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orcaster-gm-e2e-'));
    cleanups.push(async () => fs.rmSync(dir, { recursive: true, force: true }));

    const geminiWss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise<void>((r) => geminiWss.once('listening', r));
    const geminiPort = (geminiWss.address() as { port: number }).port;
    cleanups.push(async () => {
      for (const c of geminiWss.clients) c.terminate();
      await new Promise<void>((r) => geminiWss.close(() => r()));
    });

    const gmConns: WebSocket[] = [];
    const gmSetups: Array<Record<string, unknown>> = [];
    const gmMessages: Array<Record<string, unknown>> = [];
    geminiWss.on('connection', (ws) => {
      gmConns.push(ws);
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        gmMessages.push(msg);
        if (msg.setup) {
          gmSetups.push(msg.setup as Record<string, unknown>);
          ws.send(JSON.stringify({ setupComplete: {} }));
        }
      });
    });

    const mediaPort = await freePort();
    const healthPort = await freePort();
    const asterisk = new FakeAsterisk(`ws://127.0.0.1:${mediaPort}`, 'orcaster', 'ari-p', 'media-s');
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
        'asterisk:',
        `  ari_url: "http://127.0.0.1:${ariPort}"`,
        `  media_ws_port: ${mediaPort}`,
        'voice:',
        '  provider: "gemini-ws"',
        '  model: "gemini-2.5-flash-native-audio-preview"',
        `  base_url: "ws://127.0.0.1:${geminiPort}/ws"`,
        'harnesses:',
        '  - id: "m1"',
        '    type: "mock"',
        '    allowed_projects: ["app"]',
      ].join('\n'),
    );

    const logs: string[] = [];
    const child = spawn(process.execPath, [path.resolve('dist/index.js')], {
      env: {
        ...process.env,
        ORCASTER_CONFIG: configPath,
        ORCASTER_DATA_DIR: dataDir,
        ORCASTER_HEALTH_PORT: String(healthPort),
        ASTERISK_ARI_PASSWORD: 'ari-p',
        ASTERISK_MEDIA_WS_SECRET: 'media-s',
        SIP_PASSWORD_OWNER_PHONE: 'sip-p',
        GEMINI_API_KEY: 'gm-secret-e2e-key',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout?.on('data', (d) => logs.push(d.toString('utf8')));
    cleanups.push(async () => {
      if (child.exitCode === null) {
        child.kill();
        await new Promise<void>((r) => child.once('exit', () => r()));
      }
    });

    await waitFor(() => logs.some((l) => l.includes('listening on localhost health endpoint')), 5_000, 'start');
    asterisk.emitAri({ type: 'StasisStart', channel: { id: 'call-g1', name: 'PJSIP/owner-phone-1' } });
    await waitFor(() => gmSetups.length === 1 && asterisk.mediaSockets.size === 1, 5_000, 'gemini + media ready');

    // Verify Asterisk externalMedia requested slin16 for Gemini Live.
    const extReq = asterisk.requests.find((r) => r.url === '/ari/channels/externalMedia')!;
    expect((extReq.body as { format: string }).format).toBe('slin16');

    // Connect chime (15 x 640 bytes = 300 ms), then 24 kHz audio -> resampled to 16 kHz (640-byte frames).
    const [mediaId] = [...asterisk.mediaSockets.keys()];
    await waitFor(() => (asterisk.mediaInboundAudio.get(mediaId!)?.length ?? 0) === 15, 3_000, 'connect chime slin16');
    const before = asterisk.mediaInboundAudio.get(mediaId!)!.length;
    gmConns[0]!.send(JSON.stringify({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: Buffer.alloc(1920).toString('base64') } }] } } }));
    await waitFor(() => (asterisk.mediaInboundAudio.get(mediaId!)?.length ?? 0) > before, 3_000, 'downlink slin16');
    expect(asterisk.mediaInboundAudio.get(mediaId!)![before]!.byteLength).toBe(640);

    // Bump port generation via barge-in, then goAway triggers seamless session reopen while keeping audio + SIP call alive!
    gmConns[0]!.send(JSON.stringify({ serverContent: { interrupted: true } }));
    await waitFor(() => asterisk.mediaTextCommands.get(mediaId!)?.includes('FLUSH_MEDIA') ?? false, 3_000, 'FLUSH_MEDIA before goAway');
    gmConns[0]!.send(JSON.stringify({ sessionResumptionUpdate: { resumable: true, newHandle: 'resume-42' } }));
    gmConns[0]!.send(JSON.stringify({ goAway: {} }));
    await waitFor(() => gmSetups.length === 2, 5_000, 'resumed gemini session');
    expect((gmSetups[1]!.sessionResumption as { handle?: string })?.handle).toBe('resume-42');
    expect(asterisk.requests.some((r) => r.method === 'DELETE' && r.url.includes('call-g1'))).toBe(false);

    // Downlink audio on the reopened session must stay aligned with the bumped port generation.
    const afterReopenBefore = asterisk.mediaInboundAudio.get(mediaId!)!.length;
    gmConns[1]!.send(JSON.stringify({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: Buffer.alloc(1920, 0x11).toString('base64') } }] } } }));
    await waitFor(() => (asterisk.mediaInboundAudio.get(mediaId!)?.length ?? 0) > afterReopenBefore, 3_000, 'downlink after reopen');

    // Tool call on resumed session persists dispatch.
    gmConns[1]!.send(JSON.stringify({ toolCall: { functionCalls: [{ id: 'gfc1', name: 'send_task', args: { target: 'reviewer', text: 'check build' } }] } }));
    await waitFor(() => gmMessages.some((m) => 'toolResponse' in m), 3_000, 'toolResponse');
    const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8')) as { dispatches: Array<{ status: string; summary: string }> };
    expect(saved.dispatches.some((d) => d.status === 'sent' && d.summary === 'check build')).toBe(true);
    expect(logs.join('')).not.toContain('gm-secret-e2e-key');
  });
});
