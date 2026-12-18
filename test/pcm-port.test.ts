import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { buildConnectChime, ChanWebSocketPcmPort, defaultFrameSize, parseMediaStart, type MediaSocketLike } from '../src/asterisk/pcm-port.js';
import { MediaWsServer } from '../src/asterisk/ws-server.js';

function fakeSocket() {
  const sent: Array<string | Uint8Array> = [];
  const ws: MediaSocketLike = {
    readyState: WebSocket.OPEN,
    bufferedAmount: 0,
    send: (d) => sent.push(d),
    close: () => {},
    on: () => {},
  };
  return { ws, sent };
}

describe('parseMediaStart', () => {
  it('parses Asterisk key:value and JSON MEDIA_START frames', () => {
    const kv = parseMediaStart(
      'MEDIA_START connection_id:c1 channel:WebSocket/c1/0x1 channel_id:abc123 format:slin24 optimal_frame_size:960 ptime:20',
    );
    expect(kv).toEqual({ channelId: 'abc123', format: 'slin24', optimalFrameSize: 960, ptime: 20 });

    const js = parseMediaStart(JSON.stringify({ event: 'MEDIA_START', channel_id: 'xyz', format: 'slin16' }));
    expect(js?.channelId).toBe('xyz');
    expect(js?.format).toBe('slin16');

    expect(parseMediaStart('OTHER foo:bar')).toBeNull();
  });
});

describe('ChanWebSocketPcmPort', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps PCM16 even-byte aligned, drops stale generations, and sends FLUSH_MEDIA', async () => {
    const { ws, sent } = fakeSocket();
    const port = new ChanWebSocketPcmPort(ws, 24000, 2);

    await port.play(new Uint8Array([1, 2, 3]), 0);
    await port.play(new Uint8Array([4, 5, 6]), 0);
    expect(Array.from(sent[0] as Uint8Array)).toEqual([1, 2]);
    expect(Array.from(sent[1] as Uint8Array)).toEqual([3, 4]);
    expect(Array.from(sent[2] as Uint8Array)).toEqual([5, 6]);

    await port.flush();
    expect(sent[3]).toBe('FLUSH_MEDIA');

    // Stale generation 0 must be dropped; generation 1 passes.
    await port.play(new Uint8Array([9, 9]), 0);
    await port.play(new Uint8Array([7, 7]), 1);
    expect(sent.length).toBe(5);
    expect(Array.from(sent[4] as Uint8Array)).toEqual([7, 7]);
  });

  it('paces large bursts at real-time 20 ms cadence, pads tail on finish, and drops tail on flush', async () => {
    vi.useFakeTimers();
    const { ws, sent } = fakeSocket();
    const port = new ChanWebSocketPcmPort(ws, 24000, 960);

    const big = new Uint8Array(24_000);
    for (let i = 0; i < big.length; i++) big[i] = i & 0xff;
    await port.play(big, 0);
    // Only the 5-frame (100 ms) prefill cushion is sent immediately; the rest paces at 1 frame per 20 ms.
    expect(sent.length).toBe(5);
    vi.advanceTimersByTime(100);
    expect(sent.length).toBe(10);
    vi.advanceTimersByTime(320);
    expect(sent.length).toBe(25);
    for (const f of sent) expect((f as Uint8Array).byteLength).toBe(960);
    expect(Buffer.concat(sent as Uint8Array[])).toEqual(Buffer.from(big));

    // Odd partial remainder carries across calls and zero-pads on finish().
    await port.play(new Uint8Array(501).fill(0x11), 0);
    expect(sent.length).toBe(25);
    await port.play(new Uint8Array(500).fill(0x22), 0);
    vi.advanceTimersByTime(40);
    expect(sent.length).toBe(26);
    expect((sent[25] as Uint8Array).byteLength).toBe(960);
    await port.finish();
    vi.advanceTimersByTime(40);
    expect(sent.length).toBe(27);
    const tail = sent[26] as Uint8Array;
    expect(tail.byteLength).toBe(960);
    expect(tail[0]).toBe(0x22);
    expect(tail[40]).toBe(0x22);
    expect(tail[41]).toBe(0x00);

    // flush() discards buffered remainder and queued paced frames instead of leaking into next turn.
    await port.play(new Uint8Array(960 * 10).fill(0x33), 0);
    const countBeforeFlush = sent.length;
    await port.flush();
    expect(sent[countBeforeFlush]).toBe('FLUSH_MEDIA');
    vi.advanceTimersByTime(500);
    await port.finish();
    expect(sent.length).toBe(countBeforeFlush + 1);
  });

  it('builds a gentle frame-aligned connect chime for 16 kHz and 24 kHz', () => {
    for (const rate of [16000, 24000] as const) {
      const chime = buildConnectChime(rate);
      expect(chime.byteLength).toBe(defaultFrameSize(rate) * 15);
      const view = new DataView(chime.buffer, chime.byteOffset, chime.byteLength);
      let peak = 0;
      for (let i = 0; i < chime.byteLength; i += 2) {
        peak = Math.max(peak, Math.abs(view.getInt16(i, true)));
      }
      expect(peak).toBeGreaterThan(1000);
      expect(peak).toBeLessThan(8000);
    }
  });

  it('queues outbound frames during MEDIA_XOFF, resumes paced FIFO on MEDIA_XON without burst, and clears queue on flush', async () => {
    vi.useFakeTimers();
    const { ws, sent } = fakeSocket();
    const port = new ChanWebSocketPcmPort(ws, 24000, 960);

    port.setFlowControlPaused(true);
    await port.play(new Uint8Array(960).fill(0x01), 0);
    await port.play(new Uint8Array(960).fill(0x02), 0);
    expect(sent.length).toBe(0);

    // On MEDIA_XON, resumes strictly at 1 frame/20 ms with zero immediate burst.
    port.setFlowControlPaused(false);
    expect(sent.length).toBe(0);
    vi.advanceTimersByTime(20);
    expect(sent.length).toBe(1);
    expect((sent[0] as Uint8Array)[0]).toBe(0x01);
    vi.advanceTimersByTime(20);
    expect(sent.length).toBe(2);
    expect((sent[1] as Uint8Array)[0]).toBe(0x02);

    // flush() during MEDIA_XOFF drops queued frames, sends FLUSH_MEDIA, and resumes playback.
    port.setFlowControlPaused(true);
    await port.play(new Uint8Array(960).fill(0x03), 0);
    expect(sent.length).toBe(2);
    await port.flush();
    expect(sent[2]).toBe('FLUSH_MEDIA');
    await port.play(new Uint8Array(960).fill(0x04), 1);
    expect(sent.length).toBe(4);
    expect((sent[3] as Uint8Array)[0]).toBe(0x04);
  });
});

describe('MediaWsServer admission', () => {
  it('accepts valid single-use token once and rejects unauthorized or replayed sockets', async () => {
    const srv = new MediaWsServer('127.0.0.1', 0, 'top-secret', 2_000, 'orcaster');
    const { port } = await srv.start();
    const url = `ws://127.0.0.1:${port}`;
    const basic = `Basic ${Buffer.from('orcaster:top-secret').toString('base64')}`;

    try {
      // Unauthenticated connection rejected.
      const unauth = new WebSocket(url);
      const unauthCode = await new Promise<number>((r) => unauth.once('close', r));
      expect(unauthCode).toBe(1008);

      // Valid token consumed once.
      const expected = srv.expectMedia(24000);
      const c1 = new WebSocket(url, { headers: { Authorization: basic } });
      await new Promise<void>((r) => c1.once('open', r));
      c1.send(`MEDIA_START channel_id:${expected.channelId} format:slin24`);
      const pcmPort = await expected.ready;
      expect(pcmPort.sampleRate).toBe(24000);

      // Replay of same token rejected.
      const c2 = new WebSocket(url, { headers: { Authorization: basic } });
      await new Promise<void>((r) => c2.once('open', r));
      c2.send(`MEDIA_START channel_id:${expected.channelId} format:slin24`);
      const replayCode = await new Promise<number>((r) => c2.once('close', r));
      expect(replayCode).toBe(1008);

      c1.close();
    } finally {
      await srv.stop();
    }
  });
});
