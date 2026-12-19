import fs from 'node:fs';
import { isIP } from 'node:net';
import YAML from 'yaml';
import { z } from 'zod';

const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const safeId = z.string().regex(SAFE_ID_RE, 'must be alphanumeric with . _ - (no wildcards)');
const projectScopeSchema = z
  .string()
  .min(1)
  .max(128)
  .refine(
    (v) => v === '*' || (v.trim().length > 0 && !v.startsWith('-') && !/[\u0000-\u001f\u007f]/.test(v)),
    'must be "*" or a non-empty name without leading "-" or control characters',
  );

function isPrivateOrLocalIp(ip: string): boolean {
  const ver = isIP(ip);
  if (ver === 4) {
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
    const [a, b] = parts as [number, number, number, number];
    if (a === 10) return true; // RFC 1918
    if (a === 127) return true; // Loopback
    if (a === 172 && b >= 16 && b <= 31) return true; // RFC 1918
    if (a === 192 && b === 168) return true; // RFC 1918
    if (a === 100 && b >= 64 && b <= 127) return true; // RFC 6598 CGNAT / private VPN overlays
    if (a === 169 && b === 254) return true; // Link-local
    return false;
  }
  if (ver === 6) {
    const lower = ip.toLowerCase();
    if (lower === '::1') return true; // Loopback
    if (/^f[cd][0-9a-f]{2}:/.test(lower)) return true; // RFC 4193 ULA (fc00::/7)
    if (/^fe[89ab][0-9a-f]:/.test(lower)) return true; // Link-local (fe80::/10)
    return false;
  }
  return false;
}

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '::1';
}

const ipLiteralSchema = z
  .string()
  .min(1)
  .refine((v) => isIP(v) !== 0, 'must be a valid IPv4 or IPv6 literal');

const bindAddressSchema = ipLiteralSchema.refine(
  (v) => isPrivateOrLocalIp(v),
  'must be a private, VPN, or loopback IP address (wildcard and public binds are forbidden)',
);

const harnessSchema = z
  .object({
    id: safeId,
    type: z.enum(['orca', 'codex', 'mock']),
    binary: z.string().min(1).optional(),
    environment: z.string().min(1).optional(),
    endpoint: z.string().url().optional(),
    timeout_ms: z.number().int().min(100).max(120_000).optional(),
    allowed_projects: z.array(projectScopeSchema),
    read_only: z.boolean().default(false),
    options: z.record(z.string(), z.unknown()).optional(),
  })
  .strict()
  .superRefine((h, ctx) => {
    if (h.type === 'orca' && !h.binary) {
      ctx.addIssue({ code: 'custom', message: 'orca harness requires explicit binary path' });
    }
    if (h.type === 'codex') {
      if (!h.endpoint || (!h.endpoint.startsWith('ws://') && !h.endpoint.startsWith('wss://'))) {
        ctx.addIssue({ code: 'custom', message: 'codex harness requires ws:// or wss:// endpoint' });
      } else if (h.endpoint.startsWith('ws://') && !isLoopbackHost(new URL(h.endpoint).hostname)) {
        ctx.addIssue({ code: 'custom', message: 'codex harness requires wss:// for non-loopback endpoints' });
      }
    }
  });

export const configSchema = z
  .object({
    sip: z
      .object({
        bind_address: bindAddressSchema,
        port: z.number().int().min(1024).max(65535).default(5060),
        extension: z.string().regex(/^[0-9]{2,8}$/).default('100'),
        direct_extensions: z.record(z.string().regex(/^[0-9]{2,8}$/), z.string().min(1)).default({}),
        transport: z.enum(['tcp', 'tls']).default('tcp'),
        tls_keys_dir: z.string().min(1).optional(),
        codecs: z.array(z.enum(['g722', 'opus', 'ulaw', 'alaw'])).min(1).default(['g722', 'opus']),
        allowed_endpoints: z.array(safeId).min(1, 'at least one SIP endpoint is required'),
        max_concurrent_calls: z.number().int().min(1).max(4).default(1),
        max_call_minutes: z.number().int().min(1).max(240).default(60),
        idle_timeout_seconds: z.number().int().min(10).max(3600).default(600),
        rtp_timeout_seconds: z.number().int().min(5).max(300).default(30),
        rtp_port_start: z.number().int().min(1024).max(65500).default(10000),
        rtp_port_end: z.number().int().min(1028).max(65535).default(10020),
      })
      .strict()
      .refine((s) => s.rtp_port_end - s.rtp_port_start >= 4, 'RTP port range must span at least 4 ports')
      .refine((s) => s.rtp_port_end - s.rtp_port_start <= 200, 'keep RTP port range narrow (<=200 ports)'),
    asterisk: z
      .object({
        network_mode: z.enum(['bridge', 'host']).default('bridge'),
        ari_url: z.string().url().default('http://127.0.0.1:8088'),
        ari_app: safeId.default('orcaster'),
        ari_username: safeId.default('orcaster'),
        media_ws_host: bindAddressSchema.default('127.0.0.1'),
        media_ws_port: z.number().int().min(1024).max(65535).default(8766),
        media_ws_client_id: safeId.default('orcaster_media_ws'),
        media_ws_uri: z.string().url().default('ws://host.docker.internal:8766'),
      })
      .strict(),
    voice: z
      .object({
        provider: z.enum(['openai-ws', 'gemini-ws', 'mock']),
        model: z.string().min(1),
        voice: z.string().min(1).optional(),
        base_url: z.string().url().optional(),
        language: z.string().min(1).max(32).optional(),
        options: z.record(z.string(), z.unknown()).default({}),
      })
      .strict(),
    harnesses: z.array(harnessSchema).default([]),
    aliases: z.record(z.string().min(1), z.array(z.string().min(1))).default({}),
    security: z
      .object({
        record_audio: z.literal(false).default(false),
        log_transcripts: z.boolean().default(false),
        confirm_dtmf_targets: z.array(z.string().min(1)).default([]),
        media_token_ttl_seconds: z.number().int().min(1).max(30).default(5),
        dtmf_confirm_ttl_seconds: z.number().int().min(5).max(120).default(30),
        max_read_bytes: z.number().int().min(512).max(32768).default(6144),
      })
      .strict()
      .default({
        record_audio: false,
        log_transcripts: false,
        confirm_dtmf_targets: [],
        media_token_ttl_seconds: 5,
        dtmf_confirm_ttl_seconds: 30,
        max_read_bytes: 6144,
      }),
  })
  .strict();

export type AppConfig = z.infer<typeof configSchema>;

export interface RuntimeSecrets {
  ariPassword: string;
  mediaWsSecret: string;
  sipPasswords: Record<string, string>;
  openaiApiKey?: string;
  geminiApiKey?: string;
}

export function sipPasswordEnvKey(endpoint: string): string {
  return `SIP_PASSWORD_${endpoint.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`;
}

export function loadDotEnv(filePath: string, target: NodeJS.ProcessEnv = process.env): void {
  if (!fs.existsSync(filePath)) return;
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!target[key]?.trim() && val.trim()) target[key] = val;
  }
}

export function loadConfig(configPath: string): AppConfig {
  const raw = fs.readFileSync(configPath, 'utf8');
  const parsed = YAML.parse(raw);
  return configSchema.parse(parsed);
}

export function loadSecrets(config: AppConfig, env: NodeJS.ProcessEnv = process.env): RuntimeSecrets {
  const requireEnv = (key: string): string => {
    const val = env[key]?.trim();
    if (!val) throw new Error(`Missing required environment secret: ${key}`);
    return val;
  };
  const ariPassword = requireEnv('ASTERISK_ARI_PASSWORD');
  const mediaWsSecret = requireEnv('ASTERISK_MEDIA_WS_SECRET');
  const sipPasswords: Record<string, string> = {};
  for (const ep of config.sip.allowed_endpoints) {
    sipPasswords[ep] = requireEnv(sipPasswordEnvKey(ep));
  }
  const openaiApiKey = config.voice.provider === 'openai-ws' ? requireEnv('OPENAI_API_KEY') : env.OPENAI_API_KEY?.trim();
  const geminiApiKey = config.voice.provider === 'gemini-ws' ? requireEnv('GEMINI_API_KEY') : env.GEMINI_API_KEY?.trim();
  return { ariPassword, mediaWsSecret, sipPasswords, openaiApiKey, geminiApiKey };
}
