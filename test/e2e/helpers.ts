import http from 'node:http';
import WebSocket, { WebSocketServer } from 'ws';

export interface AriCallRecord {
  method: string;
  url: string;
  body?: unknown;
}

export class FakeAsterisk {
  private server!: http.Server;
  private ariWss!: WebSocketServer;
  private ariClient: WebSocket | null = null;
  readonly requests: AriCallRecord[] = [];
  readonly mediaSockets = new Map<string, WebSocket>();
  readonly mediaInboundAudio = new Map<string, Buffer[]>();
  readonly mediaTextCommands = new Map<string, string[]>();
  private readonly stasisChannels = new Set<string>();
  orphans: Array<{ id: string; name: string; dialplan?: { context: string } }> = [];
  port = 0;
  private stopped = false;

  constructor(private readonly mediaWsUrl: string, private readonly ariUser: string, private readonly ariPass: string, private readonly mediaSecret: string) {}

  async start(): Promise<number> {
    this.server = http.createServer(async (req, res) => {
      const auth = req.headers.authorization;
      const expected = `Basic ${Buffer.from(`${this.ariUser}:${this.ariPass}`).toString('base64')}`;
      if (auth !== expected) {
        res.writeHead(401).end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? JSON.parse(raw) : undefined;
      const url = req.url ?? '/';
      this.requests.push({ method: req.method ?? 'GET', url, body });

      if (req.method === 'GET' && url === '/ari/asterisk/info') {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ build: { os: 'Linux' } }));
        return;
      }
      if (req.method === 'GET' && url === '/ari/channels') {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(this.orphans));
        return;
      }
      if (req.method === 'POST' && url.startsWith('/ari/bridges')) {
        if (!url.includes('/addChannel')) {
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ id: `bridge-${this.requests.length}` }));
          return;
        }
        const ch = new URL(url, 'http://127.0.0.1').searchParams.get('channel') ?? '';
        if (!this.stasisChannels.has(ch)) {
          res.writeHead(422, { 'Content-Type': 'application/json' }).end(JSON.stringify({ message: 'Channel not in Stasis application' }));
          return;
        }
        res.writeHead(204).end();
        return;
      }
      if (req.method === 'POST' && url === '/ari/channels/externalMedia') {
        const b = body as { channelId: string; format: string };
        this.spawnOutboundMediaSocket(b.channelId, b.format);
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ id: b.channelId, state: 'Down' }));
        return;
      }
      res.writeHead(204).end();
    });

    this.ariWss = new WebSocketServer({ server: this.server });
    this.ariWss.on('connection', (ws) => {
      this.ariClient = ws;
    });

    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.port = (this.server.address() as { port: number }).port;
    return this.port;
  }

  private spawnOutboundMediaSocket(channelId: string, format: string): void {
    const basic = `Basic ${Buffer.from(`${this.ariUser}:${this.mediaSecret}`).toString('base64')}`;
    const ws = new WebSocket(this.mediaWsUrl, { headers: { Authorization: basic } });
    this.mediaSockets.set(channelId, ws);
    this.mediaInboundAudio.set(channelId, []);
    this.mediaTextCommands.set(channelId, []);
    ws.on('open', () => {
      const frameSize = format === 'slin16' ? 640 : 960;
      ws.send(`MEDIA_START connection_id:orcaster_media_ws channel:WebSocket/${channelId} channel_id:${channelId} format:${format} optimal_frame_size:${frameSize} ptime:20`);
      this.emitAri({ type: 'StasisStart', channel: { id: channelId, name: `WebSocket/orcaster/${channelId}` } });
    });
    ws.on('message', (data, isBinary) => {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      if (isBinary) this.mediaInboundAudio.get(channelId)?.push(buf);
      else this.mediaTextCommands.get(channelId)?.push(buf.toString('utf8'));
    });
  }

  emitAri(event: unknown): void {
    const ev = event as { type?: string; channel?: { id?: string } };
    if (ev.type === 'StasisStart' && ev.channel?.id) this.stasisChannels.add(ev.channel.id);
    if (ev.type === 'StasisEnd' && ev.channel?.id) this.stasisChannels.delete(ev.channel.id);
    if (this.ariClient?.readyState === WebSocket.OPEN) {
      this.ariClient.send(JSON.stringify(event));
    }
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    for (const ws of this.mediaSockets.values()) ws.terminate();
    for (const c of this.ariWss.clients) c.terminate();
    await new Promise<void>((r) => this.ariWss.close(() => r()));
    await new Promise<void>((r) => this.server.close(() => r()));
  }
}

export class FakeOpenAiRealtime {
  private wss!: WebSocketServer;
  readonly connections: WebSocket[] = [];
  readonly messages: Array<Record<string, unknown>> = [];
  port = 0;

  async start(): Promise<number> {
    this.wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    this.wss.on('connection', (ws) => {
      this.connections.push(ws);
      ws.send(JSON.stringify({ type: 'session.created' }));
      ws.on('message', (raw) => {
        this.messages.push(JSON.parse(raw.toString('utf8')) as Record<string, unknown>);
      });
    });
    await new Promise<void>((r) => this.wss.once('listening', r));
    this.port = (this.wss.address() as { port: number }).port;
    return this.port;
  }

  latest(): WebSocket {
    return this.connections[this.connections.length - 1]!;
  }

  async stop(): Promise<void> {
    for (const c of this.wss.clients) c.terminate();
    await new Promise<void>((r) => this.wss.close(() => r()));
  }
}

export async function waitFor(predicate: () => boolean, timeoutMs = 5_000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for ${label}`);
}
