import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import { log } from '../log.js';
import { ChanWebSocketPcmPort, formatToSampleRate, parseMediaStart } from './pcm-port.js';

interface PendingToken {
  expectedRate: 16000 | 24000;
  timer: NodeJS.Timeout;
  resolve: (port: ChanWebSocketPcmPort) => void;
  reject: (err: Error) => void;
}

export class MediaWsServer {
  private wss: WebSocketServer | null = null;
  private readonly pending = new Map<string, PendingToken>();

  constructor(
    private readonly host: string,
    private readonly port: number,
    private readonly sharedSecret: string,
    private readonly tokenTtlMs = 5_000,
    private readonly expectedUsername = 'orcaster',
  ) {}

  async start(): Promise<{ host: string; port: number }> {
    this.wss = new WebSocketServer({ host: this.host, port: this.port, maxPayload: 64 * 1024 });
    await new Promise<void>((resolve, reject) => {
      this.wss!.once('listening', resolve);
      this.wss!.once('error', reject);
    });
    this.wss.on('connection', (ws, req) => this.handleConnection(ws, req));
    const addr = this.wss.address();
    const boundPort = typeof addr === 'object' && addr ? addr.port : this.port;
    return { host: this.host, port: boundPort };
  }

  /** Mints a single-use >=128-bit channel correlation ID and awaits Asterisk's MEDIA_START. */
  expectMedia(expectedRate: 16000 | 24000): { channelId: string; ready: Promise<ChanWebSocketPcmPort>; cancel: () => void } {
    const channelId = crypto.randomBytes(16).toString('hex');
    let rejectFn!: (err: Error) => void;
    const ready = new Promise<ChanWebSocketPcmPort>((resolve, reject) => {
      rejectFn = reject;
      const timer = setTimeout(() => {
        this.pending.delete(channelId);
        reject(new Error('Timed out waiting for Asterisk chan_websocket MEDIA_START'));
      }, this.tokenTtlMs);
      this.pending.set(channelId, { expectedRate, timer, resolve, reject });
    });

    // Keep callers safe from unhandledRejection when cancel() runs before awaiting ready.
    ready.catch(() => {});

    const cancel = () => {
      const entry = this.pending.get(channelId);
      if (!entry) return;
      clearTimeout(entry.timer);
      this.pending.delete(channelId);
      rejectFn(new Error('Media correlation cancelled'));
    };

    return { channelId, ready, cancel };
  }

  private checkAuth(req: IncomingMessage): boolean {
    if (!this.sharedSecret) return false;
    const header = req.headers.authorization ?? '';
    const basic = `Basic ${Buffer.from(`${this.expectedUsername}:${this.sharedSecret}`).toString('base64')}`;
    const bearer = `Bearer ${this.sharedSecret}`;
    const eq = (expected: string): boolean => {
      const a = Buffer.from(header, 'utf8');
      const b = Buffer.from(expected, 'utf8');
      return a.byteLength === b.byteLength && crypto.timingSafeEqual(a, b);
    };
    return eq(basic) || eq(bearer);
  }

  private handleConnection(ws: WebSocket, req: IncomingMessage): void {
    if (!this.checkAuth(req)) {
      log('warn', 'rejected unauthorized chan_websocket connection');
      ws.close(1008, 'unauthorized');
      return;
    }

    let boundPort: ChanWebSocketPcmPort | null = null;
    const handshakeTimer = setTimeout(() => {
      if (!boundPort) {
        ws.close(1008, 'handshake_timeout');
      }
    }, this.tokenTtlMs);

    ws.on('message', (data, isBinary) => {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      if (!boundPort) {
        if (isBinary) {
          clearTimeout(handshakeTimer);
          ws.close(1008, 'expected_media_start');
          return;
        }
        const info = parseMediaStart(buf.toString('utf8'));
        if (!info) {
          clearTimeout(handshakeTimer);
          ws.close(1008, 'invalid_media_start');
          return;
        }
        const pending = this.pending.get(info.channelId);
        if (!pending) {
          clearTimeout(handshakeTimer);
          log('warn', 'rejected chan_websocket with unknown or expired token');
          ws.close(1008, 'unknown_token');
          return;
        }
        // Atomically consume single-use token.
        clearTimeout(pending.timer);
        clearTimeout(handshakeTimer);
        this.pending.delete(info.channelId);
        const rate = formatToSampleRate(info.format);
        boundPort = new ChanWebSocketPcmPort(ws, rate ?? pending.expectedRate, info.optimalFrameSize);
        pending.resolve(boundPort);
        return;
      }

      if (isBinary) {
        boundPort.pushInbound(buf);
      } else {
        const event = buf.toString('utf8').trim();
        if (event) {
          log('info', 'chan_websocket control event', { event: event.slice(0, 120) });
          if (event.includes('MEDIA_XOFF')) boundPort.setFlowControlPaused(true);
          else if (event.includes('MEDIA_XON')) boundPort.setFlowControlPaused(false);
        }
      }
    });

    ws.on('close', (code, reason) => {
      clearTimeout(handshakeTimer);
      if (boundPort && !boundPort.isClosed) {
        log('warn', 'chan_websocket closed by peer', { code, reason: reason.toString('utf8').slice(0, 120) });
      }
      boundPort?.close();
    });

    ws.on('error', (err) => {
      clearTimeout(handshakeTimer);
      log('warn', 'chan_websocket error', { err });
      boundPort?.close();
    });
  }

  async stop(): Promise<void> {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error('MediaWsServer stopped'));
    }
    this.pending.clear();
    if (!this.wss) return;
    for (const client of this.wss.clients) {
      client.terminate();
    }
    await new Promise<void>((resolve) => this.wss!.close(() => resolve()));
    this.wss = null;
  }
}
