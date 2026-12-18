import { describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { GeminiLiveWsVoiceProvider } from '../src/voice/gemini-ws.js';
import { AsyncQueue, type PcmPort, type VoiceEvent } from '../src/voice/types.js';

const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

describe('GeminiLiveWsVoiceProvider', () => {
  it('completes setup handshake, resamples 24->16 kHz downlink, handles barge-in, toolCall, and goAway resumption', async () => {
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise<void>((r) => wss.once('listening', r));
    const portNum = (wss.address() as { port: number }).port;
    const received: Array<Record<string, unknown>> = [];
    let reqUrl = '';

    wss.on('connection', (ws, req) => {
      reqUrl = req.url ?? '';
      ws.on('message', (raw) => received.push(JSON.parse(raw.toString('utf8')) as Record<string, unknown>));
    });

    const input = new AsyncQueue<Uint8Array>();
    const played: Array<{ len: number; gen: number }> = [];
    let flushed = 0;
    const pcmPort: PcmPort = {
      sampleRate: 16000,
      input,
      play: async (chunk, gen) => { played.push({ len: chunk.byteLength, gen }); },
      flush: async () => { flushed++; return { playedMs: 50, exact: false }; },
    };

    const provider = new GeminiLiveWsVoiceProvider({
      apiKey: 'gm-key',
      model: 'gemini-2.5-flash-native-audio-preview',
      voice: 'Puck',
      baseUrl: `ws://127.0.0.1:${portNum}/ws`,
    });
    const session = await provider.open({
      port: pcmPort,
      instructions: 'Be brief.',
      tools: [{ name: 'get_status', description: 'status', parameters: { type: 'object', properties: {} } }],
      signal: new AbortController().signal,
    });
    const events: VoiceEvent[] = [];
    void (async () => { for await (const e of session.events) events.push(e); })();

    try {
      await tick();
      expect(reqUrl).toContain('key=gm-key');
      expect(received[0]?.setup).toBeDefined();

      // Gated before setupComplete.
      input.push(new Uint8Array([1, 2, 3, 4]));
      await tick();
      expect(received.some((m) => 'realtimeInput' in m)).toBe(false);

      const serverWs = [...wss.clients][0]!;
      serverWs.send(JSON.stringify({ setupComplete: {} }));
      await tick();
      expect(events.some((e) => e.type === 'ready')).toBe(true);

      input.push(new Uint8Array([5, 6, 7, 8]));
      await tick();
      expect(received.some((m) => 'realtimeInput' in m)).toBe(true);

      // 24 kHz audio (480 samples = 960 bytes) -> ~320 samples (~640 bytes) at 16 kHz.
      const pcm24 = Buffer.alloc(960);
      serverWs.send(JSON.stringify({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: pcm24.toString('base64') } }] } } }));
      await tick();
      expect(played[0]?.gen).toBe(0);
      expect(played[0]!.len).toBeGreaterThanOrEqual(630);
      expect(played[0]!.len).toBeLessThanOrEqual(644);

      // Barge-in.
      serverWs.send(JSON.stringify({ serverContent: { interrupted: true } }));
      await tick();
      expect(flushed).toBe(1);
      expect(events.some((e) => e.type === 'interrupted')).toBe(true);

      // Tool call -> toolResponse.
      serverWs.send(JSON.stringify({ toolCall: { functionCalls: [{ id: 'tc1', name: 'get_status', args: { target: 'rev' } }] } }));
      await tick();
      expect(events.find((e) => e.type === 'tool_call')).toEqual({ type: 'tool_call', callId: 'tc1', name: 'get_status', args: { target: 'rev' } });
      await session.sendToolResult('tc1', { state: 'done' });
      await tick();
      expect(received.some((m) => 'toolResponse' in m)).toBe(true);

      // Resumption handle + goAway -> session_expiring.
      serverWs.send(JSON.stringify({ sessionResumptionUpdate: { resumable: true, newHandle: 'hdl-99' } }));
      serverWs.send(JSON.stringify({ goAway: { timeLeft: '30s' } }));
      await tick();
      expect(events.find((e) => e.type === 'session_expiring')).toEqual({ type: 'session_expiring', resumeHandle: 'hdl-99' });
    } finally {
      await session.close();
      await new Promise<void>((r) => wss.close(() => r()));
    }
  });
});
