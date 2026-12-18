const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;

const SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
  /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}\b/gi,
  /\b(password|passwd|secret|api[_-]?key|token)\s*[:=]\s*(['"]?)[^\s'"]{8,}\2/gi,
];

const SENSITIVE_KEY_RE = /pass|secret|token|authorization|api[_-]?key|pin|cookie/i;

export function stripAnsi(input: string): string {
  return input.replace(ANSI_RE, '');
}

/** Best-effort regex redaction for logs and read() snippets sent to cloud voice providers. */
export function redactSecrets(input: string): string {
  let out = input;
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, '[REDACTED]');
  }
  return out;
}

export function sanitizeExternalText(input: string, maxBytes: number): string {
  const cleaned = redactSecrets(stripAnsi(input)).trim();
  const buf = Buffer.from(cleaned, 'utf8');
  if (buf.byteLength <= maxBytes) return cleaned;
  // Tail-biased truncation preserves the latest output without splitting UTF-8 code points.
  let start = buf.byteLength - maxBytes;
  while (start < buf.byteLength && (buf[start]! & 0xc0) === 0x80) start++;
  return `[truncated]\n${buf.subarray(start).toString('utf8')}`;
}

function sanitizeValue(value: unknown, depth = 0): unknown {
  if (depth > 5) return '[max-depth]';
  if (typeof value === 'string') return redactSecrets(value);
  if (value instanceof Error) {
    return { name: value.name, message: redactSecrets(value.message) };
  }
  if (Array.isArray(value)) return value.map((v) => sanitizeValue(v, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SENSITIVE_KEY_RE.test(k) && !(typeof v === 'number' && /tokens$/i.test(k)) ? '[REDACTED]' : sanitizeValue(v, depth + 1);
    }
    return out;
  }
  return value;
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export function log(level: LogLevel, msg: string, fields?: Record<string, unknown>): void {
  const entry = {
    ts: new Date().toISOString(),
    level,
    msg: redactSecrets(msg),
    ...(fields ? (sanitizeValue(fields) as Record<string, unknown>) : {}),
  };
  process.stdout.write(`${JSON.stringify(entry)}\n`);
}
