import { describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { AsyncQueue, type PcmPort, type VoiceEvent } from '../src/voice/types.js';
import { OpenAiWsVoiceProvider } from '../src/voice/openai-ws.js';

function makePort() {
  const input = new AsyncQueue<Uint8Array>();
  const played: Array<{ bytes: number[]; gen: number }> = [];
  let flushed = 0;
  let finished = 0;
  const port: PcmPort = {
    sampleRate: 24000,
    input,
    play: async (chunk, generation) => { played.push({ bytes: Array.from(chunk), gen: generation }); },
    finish: async () => { finished++; },
    flush: async () => { flushed++; return { playedMs: 123.7, exact: false }; },
  };
  return { port, input, played, getFlushed: () => flushed, getFinished: () => finished };
}

async function startWsServer() {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((r) => wss.once('listening', r));
  const port = (wss.address() as { port: number }).port;
  return { wss, url: `ws://127.0.0.1:${port}` };
}

const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

describe('OpenAiWsVoiceProvider', () => {
  it('handles Realtime GA audio, barge-in truncation, and streamed function calls', async () => {
    const { wss, url } = await startWsServer();
    const received: Array<Record<string, unknown>> = [];
    let authHeader = '';

    wss.on('connection', (ws, req) => {
      authHeader = String(req.headers.authorization ?? '');
      ws.send(JSON.stringify({ type: 'session.created' }));
      ws.on('message', (raw) => {
        received.push(JSON.parse(raw.toString('utf8')) as Record<string, unknown>);
      });
    });

    const { port, input, played, getFlushed, getFinished } = makePort();
    const provider = new OpenAiWsVoiceProvider({ apiKey: 'sk-test-123', model: 'gpt-realtime', baseUrl: url, voice: 'alloy' });
    const session = await provider.open({
      port,
      instructions: 'Be brief.',
      tools: [{ name: 'get_status', description: 'status', parameters: { type: 'object', properties: {} } }],
      signal: new AbortController().signal,
    });
    const events: VoiceEvent[] = [];
    void (async () => { for await (const e of session.events) events.push(e); })();

    try {
      await tick();
      expect(authHeader).toBe('Bearer sk-test-123');
      expect(received.some((m) => m.type === 'session.update')).toBe(true);

      input.push(new Uint8Array([10, 20, 30, 40]));
      await tick();
      const append = received.find((m) => m.type === 'input_audio_buffer.append');
      expect(Buffer.from(String(append?.audio), 'base64')).toEqual(Buffer.from([10, 20, 30, 40]));

      const serverWs = [...wss.clients][0]!;
      // 9600 bytes = 200 ms at 24 kHz PCM16 (> mock playedMs 123.7 ms).
      const pcm200ms = Buffer.alloc(9600, 0x05);
      serverWs.send(JSON.stringify({ type: 'response.output_audio.delta', item_id: 'item_1', delta: pcm200ms.toString('base64') }));
      await tick();
      expect(played.length).toBe(1);
      expect(played[0]!.bytes.length).toBe(9600);
      expect(played[0]!.gen).toBe(0);

      // Barge-in -> flush + conversation.item.truncate; server_vad interrupt_response handles cancel server-side.
      serverWs.send(JSON.stringify({ type: 'input_audio_buffer.speech_started' }));
      await tick();
      expect(getFlushed()).toBe(1);
      expect(received.some((m) => m.type === 'response.cancel')).toBe(false);
      expect(received.some((m) => m.type === 'conversation.item.truncate' && m.item_id === 'item_1' && m.audio_end_ms === 123)).toBe(true);

      // Queue response.create while a response is active, then flush once on response.done.
      const createsBefore = received.filter((m) => m.type === 'response.create').length;
      serverWs.send(JSON.stringify({ type: 'response.output_audio.delta', item_id: 'item_2', delta: Buffer.from([3, 4]).toString('base64') }));
      await tick();
      await session.injectContext('queued update', { speak: true, untrusted: false });
      expect(received.filter((m) => m.type === 'response.create').length).toBe(createsBefore);
      serverWs.send(JSON.stringify({
        type: 'response.done',
        response: {
          usage: {
            total_tokens: 150,
            input_tokens: 100,
            output_tokens: 50,
            input_token_details: { cached_tokens: 40, audio_tokens: 70, text_tokens: 30 },
            output_token_details: { audio_tokens: 45, text_tokens: 5 },
          },
        },
      }));
      await tick();
      expect(getFinished()).toBeGreaterThanOrEqual(1);
      expect(received.filter((m) => m.type === 'response.create').length).toBe(createsBefore + 1);
      // Finish the queued response before testing tool call below.
      serverWs.send(JSON.stringify({ type: 'response.done' }));
      await tick();
      expect(events.find((e) => e.type === 'usage')).toEqual({
        type: 'usage',
        usage: {
          totalTokens: 150,
          inputTokens: 100,
          outputTokens: 50,
          cachedInputTokens: 40,
          inputAudioTokens: 70,
          inputTextTokens: 30,
          outputAudioTokens: 45,
          outputTextTokens: 5,
        },
      });

      // Streamed tool call.
      serverWs.send(JSON.stringify({ type: 'response.output_item.added', item: { type: 'function_call', call_id: 'fc_1', name: 'get_status' } }));
      serverWs.send(JSON.stringify({ type: 'response.function_call_arguments.delta', call_id: 'fc_1', delta: '{"target":' }));
      serverWs.send(JSON.stringify({ type: 'response.function_call_arguments.delta', call_id: 'fc_1', delta: '"rev"}' }));
      serverWs.send(JSON.stringify({ type: 'response.function_call_arguments.done', call_id: 'fc_1' }));
      await tick();
      expect(events.find((e) => e.type === 'tool_call')).toEqual({ type: 'tool_call', callId: 'fc_1', name: 'get_status', args: { target: 'rev' } });

      await session.sendToolResult('fc_1', { ok: true });
      await tick();
      expect(received.some((m) => m.type === 'conversation.item.create')).toBe(true);
      expect(received.some((m) => m.type === 'response.create')).toBe(true);
    } finally {
      await session.close();
      await new Promise<void>((r) => wss.close(() => r()));
    }
  });

  it('handles Live API handshake (session.start -> session.started) and gates audio until started', async () => {
    const { wss, url } = await startWsServer();
    const received: Array<Record<string, unknown>> = [];
    wss.on('connection', (ws) => {
      ws.on('message', (raw) => received.push(JSON.parse(raw.toString('utf8')) as Record<string, unknown>));
    });

    const { port, input, played } = makePort();
    Object.defineProperty(port, 'currentGeneration', { get: () => 3 });
    const provider = new OpenAiWsVoiceProvider({ apiKey: 'sk-live-test', model: 'gpt-live-1.1', baseUrl: url, protocol: 'live' });
    const session = await provider.open({ port, instructions: 'Hi', tools: [], signal: new AbortController().signal });
    try {
      await tick();
      expect(received[0]?.type).toBe('session.start');

      // Dropped before session.started.
      input.push(new Uint8Array([1, 2]));
      await tick();
      expect(received.some((m) => m.type === 'session.input_audio.append')).toBe(false);

      const serverWs = [...wss.clients][0]!;
      serverWs.send(JSON.stringify({ type: 'session.started' }));
      await tick();
      input.push(new Uint8Array([3, 4]));
      await tick();
      expect(received.some((m) => m.type === 'session.input_audio.append')).toBe(true);

      serverWs.send(JSON.stringify({ type: 'session.output_audio.delta', delta: Buffer.from([5, 6]).toString('base64') }));
      await tick();
      expect(played).toEqual([{ bytes: [5, 6], gen: 3 }]);
    } finally {
      await session.close();
      await new Promise<void>((r) => wss.close(() => r()));
    }
  });
});
