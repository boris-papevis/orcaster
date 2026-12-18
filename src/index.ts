import http from 'node:http';
import path from 'node:path';
import { AriClient, type AriEvent } from './asterisk/ari.js';
import { MediaWsServer } from './asterisk/ws-server.js';
import { CallController } from './call.js';
import { loadConfig, loadDotEnv, loadSecrets } from './config.js';
import { createHarnesses, createVoiceProvider } from './factory.js';
import { OrcaHarnessAdapter } from './harnesses/orca.js';
import { log } from './log.js';
import { DispatchStore } from './store.js';
import { ToolRuntime } from './tools.js';

async function main(): Promise<void> {
  loadDotEnv(path.resolve(process.env.ORCASTER_ENV ?? '.env'));
  const configPath = path.resolve(process.env.ORCASTER_CONFIG ?? 'config.yaml');
  const dataDir = path.resolve(process.env.ORCASTER_DATA_DIR ?? 'data');

  const config = loadConfig(configPath);
  const secrets = loadSecrets(config);
  const store = DispatchStore.open(dataDir);

  const registered = createHarnesses(config);
  for (const r of registered) {
    if (r.adapter instanceof OrcaHarnessAdapter) {
      const check = await r.adapter.verify().catch((err) => ({ ok: false, version: undefined, detail: String(err) }));
      if (check.ok) log('info', 'verified Orca harness', { id: r.adapter.id, version: check.version });
      else log('warn', 'Orca harness degraded at startup', { id: r.adapter.id, detail: check.detail });
    }
  }
  const tools = new ToolRuntime(config, store, registered);
  const voice = createVoiceProvider(config, secrets);

  const mediaServer = new MediaWsServer(
    config.asterisk.media_ws_host,
    config.asterisk.media_ws_port,
    secrets.mediaWsSecret,
    config.security.media_token_ttl_seconds * 1_000,
    config.asterisk.ari_username,
  );
  const bound = await mediaServer.start();
  log('info', 'started chan_websocket media server', { host: bound.host, port: bound.port });

  const ari = new AriClient(
    {
      baseUrl: config.asterisk.ari_url,
      app: config.asterisk.ari_app,
      username: config.asterisk.ari_username,
      password: secrets.ariPassword,
      reconnectGraceMs: 20_000,
      onFatal: () => {
        void shutdown(1);
      },
    },
    config.asterisk.media_ws_client_id,
  );

  const calls = new CallController(config, ari, mediaServer, voice, tools);
  ari.on('event', (ev: AriEvent) => {
    if (ev.type === 'StasisStart' && ev.channel) {
      void calls.handleStasisStart(ev.channel);
    } else if (ev.type === 'StasisEnd' && ev.channel) {
      void calls.handleStasisEnd(ev.channel.id);
    } else if (ev.type === 'ChannelDtmfReceived' && ev.channel && ev.digit) {
      calls.handleDtmf(ev.channel.id, ev.digit);
    }
  });

  await ari.connect();
  const swept = await ari.sweepOrphans();
  if (swept > 0) log('info', 'swept orphaned Asterisk channels on startup', { count: swept });

  let healthServer: http.Server | null = null;
  const healthPort = Number(process.env.ORCASTER_HEALTH_PORT ?? 0);
  if (Number.isInteger(healthPort) && healthPort > 0) {
    healthServer = http.createServer((req, res) => {
      if (req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, activeCalls: calls.activeCount, inFlightSends: tools.activeSendCount }));
        return;
      }
      res.writeHead(404).end();
    });
    healthServer.listen(healthPort, '127.0.0.1');
    log('info', 'listening on localhost health endpoint', { port: healthPort });
  }

  let shuttingDown = false;
  const shutdown = async (code: number) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log('info', 'shutting down gracefully', { code });
    await calls.shutdownAll();
    await tools.waitForInFlightSends(5_000);
    await store.flush();
    await ari.close();
    await mediaServer.stop();
    healthServer?.close();
    process.exit(code);
  };

  process.on('SIGTERM', () => void shutdown(0));
  process.on('SIGINT', () => void shutdown(0));
}

void main().catch((err) => {
  log('error', 'fatal startup error', { err });
  process.exit(1);
});
