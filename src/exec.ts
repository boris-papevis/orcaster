import { execFile } from 'node:child_process';
import path from 'node:path';

export const SAFE_ARG_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/;

const ALLOWED_ENV_KEYS = [
  'PATH',
  'HOME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_RUNTIME_DIR',
  'LANG',
  'LC_ALL',
  'TMPDIR',
  'TEMP',
  'TMP',
  'SystemRoot',
  'SYSTEMROOT',
];

export function assertSafeId(value: string, label: string): string {
  if (!SAFE_ARG_ID_RE.test(value)) {
    throw new Error(`Invalid ${label}: rejected by allowlist`);
  }
  return value;
}

/** Validates human-readable names (allows spaces and UTF-8; blocks leading '-' and control chars). */
export function assertSafeName(value: string, label: string): string {
  if (value.length === 0 || value.length > 128 || value.trim().length === 0 || value.startsWith('-') || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new Error(`Invalid ${label}: rejected by allowlist`);
  }
  return value;
}

/** Rejects argv text starting with '-' so it cannot be parsed as a CLI flag. */
export function assertNonFlagArg(value: string, label: string): string {
  if (value.startsWith('-')) {
    throw new Error(`Invalid ${label}: leading '-' is not permitted in argv (use stdin when supported)`);
  }
  return value;
}

export interface RunOptions {
  binary: string;
  args: string[];
  stdin?: string;
  timeoutMs?: number;
  maxBufferBytes?: number;
  extraEnv?: Record<string, string>;
  concurrencyKey?: string;
  maxConcurrent?: number;
}

export interface RunResult {
  stdout: string;
  stderr: string;
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
}

const activeByKey = new Map<string, number>();

export async function runSafe(opts: RunOptions): Promise<RunResult> {
  if (!path.isAbsolute(opts.binary)) {
    throw new Error(`Executable path must be absolute: ${opts.binary}`);
  }
  const key = opts.concurrencyKey ?? opts.binary;
  const limit = opts.maxConcurrent ?? 4;
  const current = activeByKey.get(key) ?? 0;
  if (current >= limit) {
    throw new Error(`Concurrency limit (${limit}) exceeded for ${key}`);
  }
  activeByKey.set(key, current + 1);

  const env: NodeJS.ProcessEnv = {};
  for (const k of ALLOWED_ENV_KEYS) {
    if (process.env[k] !== undefined) env[k] = process.env[k];
  }
  if (opts.extraEnv) {
    for (const [k, v] of Object.entries(opts.extraEnv)) env[k] = v;
  }

  try {
    return await new Promise<RunResult>((resolve, reject) => {
      const child = execFile(
        opts.binary,
        opts.args,
        {
          env,
          shell: false,
          timeout: opts.timeoutMs ?? 15_000,
          maxBuffer: opts.maxBufferBytes ?? 1024 * 1024,
          windowsHide: true,
        },
        (err, stdout, stderr) => {
          if (!err) {
            resolve({ stdout, stderr, code: 0, signal: null, timedOut: false });
            return;
          }
          const e = err as NodeJS.ErrnoException & { code?: number | string; signal?: NodeJS.Signals; killed?: boolean };
          if (typeof e.code === 'string' && e.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
            reject(err);
            return;
          }
          const timedOut = Boolean(e.killed && e.signal === 'SIGTERM');
          resolve({
            stdout: stdout ?? '',
            stderr: stderr ?? '',
            code: typeof e.code === 'number' ? e.code : null,
            signal: e.signal ?? null,
            timedOut,
          });
        },
      );
      if (child.stdin) {
        if (opts.stdin !== undefined) child.stdin.end(opts.stdin, 'utf8');
        else child.stdin.end();
      }
    });
  } finally {
    const next = (activeByKey.get(key) ?? 1) - 1;
    if (next <= 0) activeByKey.delete(key);
    else activeByKey.set(key, next);
  }
}
