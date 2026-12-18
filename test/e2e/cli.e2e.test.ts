import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FakeAsterisk } from './helpers.js';

const DIST_CLI = path.resolve('dist/cli.js');
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function runCli(args: string[], cwd: string, env: Record<string, string>) {
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    execFile(process.execPath, [DIST_CLI, ...args], { cwd, env: { ...process.env, ...env } }, (err, stdout, stderr) => {
      const code = err && typeof (err as { code?: unknown }).code === 'number' ? Number((err as { code?: number }).code) : err ? 1 : 0;
      resolve({ code, stdout, stderr });
    });
  });
}

describe('CLI E2E (real compiled dist/cli.js)', () => {
  it('runs init idempotently, preserves secrets when adding an endpoint, runs doctor, and runs chat REPL', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orcaster-cli-e2e-'));
    cleanups.push(async () => fs.rmSync(dir, { recursive: true, force: true }));

    const asterisk = new FakeAsterisk('ws://127.0.0.1:9999', 'orcaster', 'unused', 'unused');
    const ariPort = await asterisk.start();
    cleanups.push(() => asterisk.stop());

    const configPath = path.join(dir, 'config.yaml');
    const envPath = path.join(dir, '.env');
    const dataDir = path.join(dir, 'data');
    fs.writeFileSync(
      configPath,
      [
        'sip:',
        '  bind_address: "127.0.0.1"',
        '  allowed_endpoints: ["phone-1"]',
        'asterisk:',
        `  ari_url: "http://127.0.0.1:${ariPort}"`,
        'voice:',
        '  provider: "mock"',
        '  model: "mock-1"',
      ].join('\n'),
    );

    const env = { ORCASTER_CONFIG: configPath, ORCASTER_ENV: envPath, ORCASTER_DATA_DIR: dataDir };
    const r1 = await runCli(['init'], dir, env);
    expect(r1.code).toBe(0);
    expect(r1.stdout).toContain('new secrets: 3');
    const env1 = fs.readFileSync(envPath, 'utf8');
    const phone1Pw = env1.match(/SIP_PASSWORD_PHONE_1=(.+)/)?.[1];
    const ariPw = env1.match(/ASTERISK_ARI_PASSWORD=(.+)/)?.[1]!;

    // Add second endpoint and re-run init -> only 1 new secret generated; old password untouched.
    fs.writeFileSync(configPath, fs.readFileSync(configPath, 'utf8').replace('["phone-1"]', '["phone-1", "phone-2"]'));
    const r2 = await runCli(['init'], dir, env);
    expect(r2.code).toBe(0);
    expect(r2.stdout).toContain('new secrets: 1');
    const env2 = fs.readFileSync(envPath, 'utf8');
    expect(env2.match(/SIP_PASSWORD_PHONE_1=(.+)/)?.[1]).toBe(phone1Pw);
    const pjsip = fs.readFileSync(path.join(dir, 'deploy/asterisk/generated/pjsip.conf'), 'utf8');
    expect(pjsip).toContain('[phone-2]');

    // Doctor against live FakeAsterisk (with matching ARI password).
    (asterisk as unknown as { ariPass: string }).ariPass = ariPw.trim();
    const docOk = await runCli(['doctor'], dir, env);
    expect(docOk.code).toBe(0);
    expect(docOk.stdout).toContain('[PASS] asterisk-ari');
    expect(docOk.stdout).toContain('[UNTESTED] voice-api');

    // Doctor fails when ARI is down.
    await asterisk.stop();
    const docFail = await runCli(['doctor'], dir, env);
    expect(docFail.code).toBe(1);
    expect(docFail.stdout).toContain('[FAIL] asterisk-ari');

    // Local text-only chat REPL persists a sent dispatch.
    const chatOut = await new Promise<string>((resolve) => {
      const child = spawn(process.execPath, [DIST_CLI, 'chat'], { cwd: dir, env: { ...process.env, ...env } });
      let out = '';
      child.stdout.on('data', (d) => { out += d.toString('utf8'); });
      child.once('exit', () => resolve(out));
      child.stdin.end('targets\nselect reviewer\nstatus\nread\nsend hello e2e\nexit\n');
    });
    expect(chatOut).toContain('mock/reviewer');
    expect(chatOut).toContain('All tests passed');
    const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8')) as { dispatches: Array<{ summary: string }> };
    expect(saved.dispatches.some((d) => d.summary === 'hello e2e')).toBe(true);
  }, 15_000);
});
