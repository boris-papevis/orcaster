import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { configSchema, loadDotEnv, loadSecrets } from '../src/config.js';
import { log, redactSecrets, sanitizeExternalText } from '../src/log.js';

function baseConfig() {
  return {
    sip: {
      bind_address: '10.0.0.10',
      allowed_endpoints: ['owner-phone'],
    },
    asterisk: {},
    voice: {
      provider: 'mock' as const,
      model: 'mock-1',
    },
  };
}

describe('configSchema', () => {
  it('accepts minimal valid private config and applies secure defaults', () => {
    const cfg = configSchema.parse(baseConfig());
    expect(cfg.sip.transport).toBe('tcp');
    expect(cfg.sip.max_concurrent_calls).toBe(1);
    expect(cfg.sip.rtp_timeout_seconds).toBe(30);
    expect(cfg.sip.rtp_port_start).toBe(10000);
    expect(cfg.sip.rtp_port_end).toBe(10020);
    expect(cfg.security.record_audio).toBe(false);
    expect(cfg.security.log_transcripts).toBe(false);
    expect(cfg.sip.idle_timeout_seconds).toBe(600);
    expect(cfg.security.media_token_ttl_seconds).toBe(5);
  });

  it('rejects wildcard bind addresses (0.0.0.0 / ::) and UDP transport', () => {
    const c1 = baseConfig();
    c1.sip.bind_address = '0.0.0.0';
    expect(() => configSchema.parse(c1)).toThrow();

    const c2 = baseConfig();
    c2.sip.bind_address = '::';
    expect(() => configSchema.parse(c2)).toThrow();

    expect(() => configSchema.parse({ ...baseConfig(), sip: { ...baseConfig().sip, transport: 'udp' } })).toThrow();
  });

  it('rejects empty allowed_endpoints, wildcard IDs, unknown keys, and zero timeouts', () => {
    expect(() => configSchema.parse({ ...baseConfig(), sip: { ...baseConfig().sip, allowed_endpoints: [] } })).toThrow();
    expect(() => configSchema.parse({ ...baseConfig(), sip: { ...baseConfig().sip, allowed_endpoints: ['*'] } })).toThrow();
    expect(() => configSchema.parse({ ...baseConfig(), extra_key: true })).toThrow();
    expect(() => configSchema.parse({ ...baseConfig(), sip: { ...baseConfig().sip, max_call_minutes: 0 } })).toThrow();
    expect(() => configSchema.parse({ ...baseConfig(), security: { record_audio: true } })).toThrow();
    // sip.direct_extensions accepts numeric extension keys and rejects non-numeric keys.
    expect(
      configSchema.parse({
        ...baseConfig(),
        sip: { ...baseConfig().sip, direct_extensions: { '101': 'o/bot:ops' } },
      }).sip.direct_extensions,
    ).toEqual({ '101': 'o/bot:ops' });
    expect(() =>
      configSchema.parse({
        ...baseConfig(),
        sip: { ...baseConfig().sip, direct_extensions: { bad: 'o/bot:ops' } },
      }),
    ).toThrow();
    // Harness allowed_projects accepts "*" (explicit opt-in) and names with spaces, while rejecting leading "-".
    expect(() =>
      configSchema.parse({
        ...baseConfig(),
        harnesses: [{ id: 'o', type: 'orca', binary: '/usr/bin/orca-ide', allowed_projects: ['*', 'build bot'] }],
      }),
    ).not.toThrow();
    expect(() =>
      configSchema.parse({
        ...baseConfig(),
        harnesses: [{ id: 'o', type: 'orca', binary: '/usr/bin/orca-ide', allowed_projects: ['--bad'] }],
      }),
    ).toThrow();
  });

  it('requires orca harness binary path and enforces required env secrets', () => {
    expect(() =>
      configSchema.parse({ ...baseConfig(), harnesses: [{ id: 'o', type: 'orca', allowed_projects: [] }] }),
    ).toThrow();

    const cfg = configSchema.parse(baseConfig());
    expect(() => loadSecrets(cfg, {})).toThrow(/ASTERISK_ARI_PASSWORD/);
    const secrets = loadSecrets(cfg, {
      ASTERISK_ARI_PASSWORD: 'a',
      ASTERISK_MEDIA_WS_SECRET: 'b',
      SIP_PASSWORD_OWNER_PHONE: 'c',
    });
    expect(secrets.sipPasswords['owner-phone']).toBe('c');

    expect(() =>
      configSchema.parse({ ...baseConfig(), harnesses: [{ id: 'c', type: 'codex', allowed_projects: ['app'] }] }),
    ).toThrow();
    const gCfg = configSchema.parse({
      ...baseConfig(),
      voice: { provider: 'gemini-ws', model: 'gemini-live' },
      harnesses: [{ id: 'c', type: 'codex', endpoint: 'wss://10.0.0.10:8765', allowed_projects: ['app'] }],
    });
    expect(() => loadSecrets(gCfg, { ASTERISK_ARI_PASSWORD: 'a', ASTERISK_MEDIA_WS_SECRET: 'b', SIP_PASSWORD_OWNER_PHONE: 'c' })).toThrow(/GEMINI_API_KEY/);
    const gSecrets = loadSecrets(gCfg, {
      ASTERISK_ARI_PASSWORD: 'a',
      ASTERISK_MEDIA_WS_SECRET: 'b',
      SIP_PASSWORD_OWNER_PHONE: 'c',
      GEMINI_API_KEY: 'gk',
    });
    expect(gSecrets.geminiApiKey).toBe('gk');

    // media_ws_host 0.0.0.0 is allowed only in isolated bridge mode (not host mode).
    expect(() =>
      configSchema.parse({ ...baseConfig(), asterisk: { network_mode: 'bridge', media_ws_host: '0.0.0.0' } }),
    ).not.toThrow();
    expect(() =>
      configSchema.parse({ ...baseConfig(), asterisk: { network_mode: 'host', media_ws_host: '0.0.0.0' } }),
    ).toThrow();

    // loadDotEnv preserves exported env vars, ignores empty .env entries, and fills empty env vars.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orcaster-env-'));
    try {
      const envFile = path.join(dir, '.env');
      fs.writeFileSync(envFile, 'OPENAI_API_KEY=from-file\nGEMINI_API_KEY=\nEXTRA=filled\n', 'utf8');
      const target: NodeJS.ProcessEnv = { OPENAI_API_KEY: 'from-shell', GEMINI_API_KEY: 'shell-gem', EXTRA: '' };
      loadDotEnv(envFile, target);
      expect(target.OPENAI_API_KEY).toBe('from-shell');
      expect(target.GEMINI_API_KEY).toBe('shell-gem');
      expect(target.EXTRA).toBe('filled');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('log & external text sanitization', () => {
  it('strips ANSI, redacts common secrets, and truncates from the tail', () => {
    const raw = '\u001b[31merror\u001b[0m sk-proj-abcdefghijklmnopqrstuvwxyz123456\n' + 'a'.repeat(100) + 'END';
    const out = sanitizeExternalText(raw, 40);
    expect(out).not.toContain('\u001b');
    expect(out).not.toContain('sk-proj-');
    expect(out).toContain('[truncated]');
    expect(out.endsWith('END')).toBe(true);
    expect(redactSecrets('token=supersecretvalue123')).toBe('[REDACTED]');

    const lines: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      lines.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    try {
      log('info', 'usage check', {
        token: 'secret-value',
        pin: 1234,
        usage: { inputTokens: 120, outputTokens: 45, totalTokens: 165 },
      });
    } finally {
      process.stdout.write = origWrite;
    }
    const parsed = JSON.parse(lines[0]!) as { token: string; pin: string; usage: { inputTokens: number; outputTokens: number; totalTokens: number } };
    expect(parsed.token).toBe('[REDACTED]');
    expect(parsed.pin).toBe('[REDACTED]');
    expect(parsed.usage).toEqual({ inputTokens: 120, outputTokens: 45, totalTokens: 165 });
  });
});
