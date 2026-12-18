import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import { log } from '../log.js';

export interface AriChannel {
  id: string;
  name: string;
  caller?: { number?: string; name?: string };
  dialplan?: { context?: string; exten?: string };
}

export interface AriEvent {
  type: string;
  channel?: AriChannel;
  digit?: string;
}

export interface AriClientOptions {
  baseUrl: string;
  app: string;
  username: string;
  password: string;
  reconnectGraceMs?: number;
  onFatal?: (reason: string) => void;
}

export interface TelephonyControl {
  answer(channelId: string): Promise<void>;
  hangup(channelId: string, reason?: string): Promise<void>;
  playSound(channelId: string, media: string): Promise<void>;
  attachExternalMedia(callerChannelId: string, mediaChannelId: string, format: string): Promise<string>;
  destroyBridge(bridgeId: string): Promise<void>;
}

export class AriClient extends EventEmitter implements TelephonyControl {
  private ws: WebSocket | null = null;
  private stopping = false;
  private fatalFired = false;
  private disconnectedSinceMs: number | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private backoffMs = 1_000;
  private readonly authHeader: string;
  private readonly baseUrl: string;

  constructor(private readonly opts: AriClientOptions, private readonly mediaWsClientId: string) {
    super();
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.authHeader = `Basic ${Buffer.from(`${opts.username}:${opts.password}`).toString('base64')}`;
  }

  async connect(): Promise<void> {
    this.stopping = false;
    await this.openWs();
  }

  private openWs(): Promise<void> {
    const wsBase = this.baseUrl.replace(/^http/, 'ws');
    const url = `${wsBase}/ari/events?app=${encodeURIComponent(this.opts.app)}&subscribeAll=false`;
    return new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(url, { headers: { Authorization: this.authHeader } });
      this.ws = ws;
      let settled = false;

      ws.once('open', () => {
        settled = true;
        this.disconnectedSinceMs = null;
        this.backoffMs = 1_000;
        log('info', 'connected to Asterisk ARI');
        resolve();
      });

      ws.on('message', (raw) => {
        try {
          const ev = JSON.parse(raw.toString('utf8')) as AriEvent;
          this.emit('event', ev);
        } catch {
          // Ignore malformed event.
        }
      });

      ws.on('error', (err) => {
        log('warn', 'ARI websocket error', { err });
        if (!settled) {
          settled = true;
          reject(err);
        }
      });

      ws.on('close', () => {
        if (this.stopping) return;
        this.scheduleReconnect();
      });
    });
  }

  private scheduleReconnect(): void {
    if (this.stopping || this.fatalFired || this.reconnectTimer) return;
    const now = Date.now();
    if (this.disconnectedSinceMs === null) this.disconnectedSinceMs = now;
    const grace = this.opts.reconnectGraceMs ?? 20_000;
    if (now - this.disconnectedSinceMs >= grace) {
      this.fatalFired = true;
      log('error', 'ARI disconnect exceeded grace window; exiting for supervisor restart');
      this.opts.onFatal?.('ari_disconnected');
      return;
    }
    const delay = this.backoffMs;
    this.backoffMs = Math.min(this.backoffMs * 2, 5_000);
    log('warn', 'ARI disconnected; reconnecting', { delayMs: delay });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.openWs().catch(() => {
        if (!this.stopping) this.scheduleReconnect();
      });
    }, delay);
  }

  private async request(method: string, route: string, body?: unknown): Promise<Response> {
    const res = await fetch(`${this.baseUrl}${route}`, {
      method,
      headers: {
        Authorization: this.authHeader,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    if (!res.ok && res.status !== 404) {
      const detail = (await res.text().catch(() => '')).trim().slice(0, 300);
      throw new Error(`ARI ${method} ${route} failed with ${res.status}${detail ? `: ${detail}` : ''}`);
    }
    return res;
  }

  async answer(channelId: string): Promise<void> {
    await this.request('POST', `/ari/channels/${encodeURIComponent(channelId)}/answer`);
  }

  async hangup(channelId: string, reason = 'normal'): Promise<void> {
    await this.request('DELETE', `/ari/channels/${encodeURIComponent(channelId)}?reason=${encodeURIComponent(reason)}`);
  }

  async playSound(channelId: string, media: string): Promise<void> {
    await this.request('POST', `/ari/channels/${encodeURIComponent(channelId)}/play?media=${encodeURIComponent(media)}`);
  }

  private waitForStasisStart(channelId: string, timeoutMs = 5_000): { promise: Promise<void>; cancel: () => void } {
    let cleanup = () => {};
    const promise = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`Timed out waiting for StasisStart on externalMedia channel ${channelId}`));
      }, timeoutMs);
      timer.unref();
      const onEvent = (ev: AriEvent) => {
        if (ev.channel?.id !== channelId) return;
        if (ev.type === 'StasisStart') {
          cleanup();
          resolve();
        } else if (ev.type === 'ChannelDestroyed') {
          cleanup();
          reject(new Error(`externalMedia channel ${channelId} destroyed before entering Stasis`));
        }
      };
      cleanup = () => {
        clearTimeout(timer);
        this.off('event', onEvent);
      };
      this.on('event', onEvent);
    });
    promise.catch(() => {});
    return { promise, cancel: cleanup };
  }

  async attachExternalMedia(callerChannelId: string, mediaChannelId: string, format: string): Promise<string> {
    const bridgeRes = await this.request('POST', '/ari/bridges?type=mixing');
    const bridge = (await bridgeRes.json()) as { id: string };
    let mediaCreated = false;
    const stasisWait = this.waitForStasisStart(mediaChannelId);
    try {
      await this.request('POST', `/ari/bridges/${encodeURIComponent(bridge.id)}/addChannel?channel=${encodeURIComponent(callerChannelId)}`);
      await this.request('POST', '/ari/channels/externalMedia', {
        channelId: mediaChannelId,
        app: this.opts.app,
        external_host: this.mediaWsClientId,
        format,
        transport: 'websocket',
        encapsulation: 'none',
        direction: 'both',
      });
      mediaCreated = true;
      await stasisWait.promise;
      await this.request('POST', `/ari/bridges/${encodeURIComponent(bridge.id)}/addChannel?channel=${encodeURIComponent(mediaChannelId)}`);
      return bridge.id;
    } catch (err) {
      stasisWait.cancel();
      if (mediaCreated) await this.hangup(mediaChannelId, 'normal').catch(() => {});
      await this.destroyBridge(bridge.id).catch(() => {});
      throw err;
    }
  }

  async destroyBridge(bridgeId: string): Promise<void> {
    await this.request('DELETE', `/ari/bridges/${encodeURIComponent(bridgeId)}`);
  }

  async sweepOrphans(): Promise<number> {
    const res = await this.request('GET', '/ari/channels');
    if (!res.ok) return 0;
    const channels = (await res.json()) as AriChannel[];
    let hungUp = 0;
    for (const ch of channels) {
      if (ch.name.startsWith('WebSocket/') || ch.dialplan?.context === 'orcaster-private') {
        await this.hangup(ch.id, 'normal').catch(() => {});
        hungUp++;
      }
    }
    return hungUp;
  }

  async ping(): Promise<boolean> {
    try {
      const res = await fetch(`${this.baseUrl}/ari/asterisk/info`, { headers: { Authorization: this.authHeader } });
      return res.ok;
    } catch {
      return false;
    }
  }

  async close(): Promise<void> {
    this.stopping = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.ws?.close();
    this.ws = null;
  }
}

/** Extracts PJSIP endpoint name from an Asterisk channel name like "PJSIP/owner-phone-00000001". */
export function extractPjsipEndpoint(channelName: string): string | null {
  if (!channelName.startsWith('PJSIP/')) return null;
  const rest = channelName.slice('PJSIP/'.length);
  const lastDash = rest.lastIndexOf('-');
  return lastDash > 0 ? rest.slice(0, lastDash) : rest;
}
