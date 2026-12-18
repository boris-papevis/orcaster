import WebSocket from 'ws';
import { AsyncQueue, type PcmPort } from '../voice/types.js';

export interface MediaStartInfo {
  channelId: string;
  format: string;
  optimalFrameSize?: number;
  ptime?: number;
}

/** Parses Asterisk chan_websocket MEDIA_START text frames (key:value or JSON). */
export function parseMediaStart(text: string): MediaStartInfo | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('{')) {
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      if (obj.event !== 'MEDIA_START' && obj.type !== 'MEDIA_START') return null;
      const channelId = typeof obj.channel_id === 'string' ? obj.channel_id : '';
      const format = typeof obj.format === 'string' ? obj.format : '';
      if (!channelId || !format) return null;
      return {
        channelId,
        format,
        optimalFrameSize: typeof obj.optimal_frame_size === 'number' ? obj.optimal_frame_size : undefined,
        ptime: typeof obj.ptime === 'number' ? obj.ptime : undefined,
      };
    } catch {
      return null;
    }
  }
  if (!trimmed.startsWith('MEDIA_START')) return null;
  const fields: Record<string, string> = {};
  for (const part of trimmed.split(/\s+/).slice(1)) {
    const idx = part.indexOf(':');
    if (idx > 0) fields[part.slice(0, idx)] = part.slice(idx + 1);
  }
  if (!fields.channel_id || !fields.format) return null;
  return {
    channelId: fields.channel_id,
    format: fields.format,
    optimalFrameSize: fields.optimal_frame_size ? Number(fields.optimal_frame_size) : undefined,
    ptime: fields.ptime ? Number(fields.ptime) : undefined,
  };
}

export function formatToSampleRate(format: string): 16000 | 24000 {
  if (format === 'slin16') return 16000;
  return 24000;
}

export interface MediaSocketLike {
  readonly readyState: number;
  readonly bufferedAmount: number;
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
  on(event: 'message', listener: (data: Buffer, isBinary: boolean) => void): unknown;
  on(event: 'close', listener: () => void): unknown;
  on(event: 'error', listener: (err: Error) => void): unknown;
}

const MAX_BUFFERED_BYTES = 96 * 1024; // ~2 s at 24 kHz PCM16
const MAX_OUT_QUEUE_BYTES = 6 * 1024 * 1024; // ~131 s at 24 kHz PCM16 paced outbound queue
// Keep each WS binary frame inside a single TCP segment so Asterisk ws_safe_read never hits its sanity-loop limit.
const MAX_FRAME_BYTES = 1400;
// Small cushion (5 * 20 ms = 100 ms) absorbs OS timer jitter while staying far below Asterisk's 900-frame MEDIA_XOFF mark.
const PREFILL_FRAMES = 5;

export function defaultFrameSize(sampleRate: 16000 | 24000): number {
  return (sampleRate * 2 * 20) / 1000; // 640 bytes for slin16, 960 bytes for slin24
}

/** Synthesizes a soft 300 ms two-note ascending chime (C5 -> E5, PCM16LE, aligned to 20 ms frames). */
export function buildConnectChime(sampleRate: 16000 | 24000): Uint8Array {
  const totalSamples = (sampleRate * 300) / 1000; // 15 frames at 20 ms
  const buf = new ArrayBuffer(totalSamples * 2);
  const view = new DataView(buf);
  const amplitude = 0.12; // ~-18.4 dBFS
  const notes = [
    { freq: 523.25, start: 0.02, end: 0.16, attack: 0.015, release: 0.09 }, // C5
    { freq: 659.25, start: 0.11, end: 0.28, attack: 0.015, release: 0.12 }, // E5
  ];
  for (let i = 0; i < totalSamples; i++) {
    const t = i / sampleRate;
    let sample = 0;
    for (const n of notes) {
      if (t < n.start || t > n.end) continue;
      const local = t - n.start;
      const remain = n.end - t;
      let env = 1;
      if (local < n.attack) env *= 0.5 - 0.5 * Math.cos((Math.PI * local) / n.attack);
      if (remain < n.release) env *= 0.5 - 0.5 * Math.cos((Math.PI * remain) / n.release);
      sample += Math.sin(2 * Math.PI * n.freq * local) * env;
    }
    const clamped = Math.max(-1, Math.min(1, sample * amplitude));
    view.setInt16(i * 2, Math.round(clamped * 32767), true);
  }
  return new Uint8Array(buf);
}

export class ChanWebSocketPcmPort implements PcmPort {
  readonly sampleRate: 16000 | 24000;
  readonly frameSize: number;
  readonly input = new AsyncQueue<Uint8Array>();
  private readonly frameMs: number;
  private generation = 0;
  private pendingOut: Uint8Array = new Uint8Array(0);
  private bytesSentThisTurn = 0;
  private turnStartedAtMs: number | null = null;
  private xoff = false;
  private outQueue: Uint8Array[] = [];
  private outHead = 0;
  private outQueuedBytes = 0;
  private pacingAnchorMs: number | null = null;
  private framesSentSinceAnchor = 0;
  private drainTimer: NodeJS.Timeout | null = null;
  private closed = false;

  constructor(private readonly ws: MediaSocketLike, sampleRate: 16000 | 24000, optimalFrameSize?: number) {
    this.sampleRate = sampleRate;
    const candidate = optimalFrameSize !== undefined && Number.isFinite(optimalFrameSize) && optimalFrameSize >= 2
      ? Math.min(Math.floor(optimalFrameSize / 2) * 2, MAX_FRAME_BYTES)
      : defaultFrameSize(sampleRate);
    this.frameSize = Math.max(2, candidate);
    const bytesPerMs = (sampleRate * 2) / 1000;
    this.frameMs = this.frameSize / bytesPerMs;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get currentGeneration(): number {
    return this.generation;
  }

  pushInbound(data: Uint8Array): void {
    if (!this.closed && data.byteLength > 0) {
      this.input.push(data);
    }
  }

  setFlowControlPaused(paused: boolean): void {
    if (this.closed) return;
    this.xoff = paused;
    if (paused) {
      if (this.drainTimer) {
        clearTimeout(this.drainTimer);
        this.drainTimer = null;
      }
      return;
    }
    // On MEDIA_XON Asterisk's queue is still ~700 frames full; resume at strict 1x real-time with zero burst.
    this.pacingAnchorMs = performance.now();
    this.framesSentSinceAnchor = PREFILL_FRAMES;
    this.drainQueue();
  }

  private compactQueue(): void {
    this.outQueue = [];
    this.outHead = 0;
    this.outQueuedBytes = 0;
  }

  private clearQueue(): void {
    this.compactQueue();
    if (this.drainTimer) {
      clearTimeout(this.drainTimer);
      this.drainTimer = null;
    }
  }

  private scheduleDrain(delayMs: number): void {
    if (this.drainTimer || this.closed || this.xoff) return;
    this.drainTimer = setTimeout(() => {
      this.drainTimer = null;
      this.drainQueue();
    }, Math.max(1, Math.ceil(delayMs)));
    this.drainTimer.unref();
  }

  private enqueueFrame(frame: Uint8Array): void {
    if (this.outQueuedBytes + frame.byteLength > MAX_OUT_QUEUE_BYTES) {
      return;
    }
    this.outQueue.push(Uint8Array.from(frame));
    this.outQueuedBytes += frame.byteLength;
  }

  private drainQueue(): void {
    if (this.closed || this.xoff || this.ws.readyState !== WebSocket.OPEN) return;
    if (this.outHead >= this.outQueue.length) {
      this.compactQueue();
      return;
    }

    const now = performance.now();
    // Re-anchor after an idle gap once previously sent audio has finished playing out.
    if (this.pacingAnchorMs === null || now > this.pacingAnchorMs + this.framesSentSinceAnchor * this.frameMs) {
      this.pacingAnchorMs = now;
      this.framesSentSinceAnchor = 0;
    }

    const allowed = Math.floor((now - this.pacingAnchorMs) / this.frameMs) + PREFILL_FRAMES;
    while (this.outHead < this.outQueue.length && this.framesSentSinceAnchor < allowed) {
      if (this.xoff || this.closed || this.ws.readyState !== WebSocket.OPEN) return;
      if (this.ws.bufferedAmount > MAX_BUFFERED_BYTES) {
        this.scheduleDrain(20);
        return;
      }
      const frame = this.outQueue[this.outHead++]!;
      this.outQueuedBytes = Math.max(0, this.outQueuedBytes - frame.byteLength);
      if (this.turnStartedAtMs === null) this.turnStartedAtMs = Date.now();
      this.bytesSentThisTurn += frame.byteLength;
      this.framesSentSinceAnchor += 1;
      this.ws.send(frame);
    }

    if (this.outHead >= this.outQueue.length) {
      this.compactQueue();
      return;
    }

    if (this.outHead >= 256 && this.outHead * 2 >= this.outQueue.length) {
      this.outQueue = this.outQueue.slice(this.outHead);
      this.outHead = 0;
    }

    const nextSlotIndex = this.framesSentSinceAnchor - PREFILL_FRAMES + 1;
    const nextDueMs = this.pacingAnchorMs + nextSlotIndex * this.frameMs;
    this.scheduleDrain(nextDueMs - performance.now());
  }

  async play(chunk: Uint8Array, generation: number): Promise<void> {
    if (this.closed || generation !== this.generation || this.ws.readyState !== WebSocket.OPEN) {
      return;
    }
    if (chunk.byteLength === 0) {
      return;
    }
    const combined = this.pendingOut.byteLength > 0 ? Buffer.concat([this.pendingOut, chunk]) : chunk;
    let offset = 0;
    while (offset + this.frameSize <= combined.byteLength) {
      if (this.ws.readyState !== WebSocket.OPEN) {
        this.pendingOut = new Uint8Array(0);
        return;
      }
      const frame = combined.subarray(offset, offset + this.frameSize);
      this.enqueueFrame(frame);
      offset += this.frameSize;
    }
    // Copy only the small tail so we never retain a large backing buffer.
    this.pendingOut = offset < combined.byteLength ? Uint8Array.from(combined.subarray(offset)) : new Uint8Array(0);
    this.drainQueue();
  }

  async finish(): Promise<void> {
    if (this.closed || this.pendingOut.byteLength === 0 || this.ws.readyState !== WebSocket.OPEN) {
      this.pendingOut = new Uint8Array(0);
      return;
    }
    const padded = new Uint8Array(this.frameSize);
    padded.set(this.pendingOut);
    this.pendingOut = new Uint8Array(0);
    this.enqueueFrame(padded);
    this.drainQueue();
  }

  resetTurn(): void {
    this.bytesSentThisTurn = 0;
    this.turnStartedAtMs = null;
  }

  async waitUntilDrained(timeoutMs = 5_000): Promise<void> {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    while (!this.closed && this.outHead < this.outQueue.length && Date.now() < deadline) {
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 40);
        t.unref();
      });
    }
  }

  async flush(): Promise<{ playedMs: number; exact: boolean }> {
    this.generation += 1;
    this.pendingOut = new Uint8Array(0);
    this.clearQueue();
    this.xoff = false;
    this.pacingAnchorMs = null;
    this.framesSentSinceAnchor = 0;
    const playedMs = this.estimatePlayedMs();
    this.bytesSentThisTurn = 0;
    this.turnStartedAtMs = null;
    if (!this.closed && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send('FLUSH_MEDIA');
    }
    return { playedMs, exact: false };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.pendingOut = new Uint8Array(0);
    this.clearQueue();
    this.input.close();
    if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
      this.ws.close();
    }
  }

  private estimatePlayedMs(): number {
    if (this.turnStartedAtMs === null || this.bytesSentThisTurn === 0) return 0;
    const bytesPerMs = (this.sampleRate * 2) / 1000;
    const sentMs = this.bytesSentThisTurn / bytesPerMs;
    const elapsedMs = Date.now() - this.turnStartedAtMs;
    return Math.min(sentMs, Math.max(0, elapsedMs));
  }
}
