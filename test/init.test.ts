import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runInit } from '../src/cli.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('orcaster init', () => {
  it('generates secrets once without overwriting and renders safe Asterisk configs', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orcaster-init-'));
    dirs.push(dir);
    const configPath = path.join(dir, 'config.yaml');
    const envPath = path.join(dir, '.env');
    const outDir = path.join(dir, 'asterisk');

    fs.writeFileSync(
      configPath,
      [
        'sip:',
        '  bind_address: "10.0.0.10"',
        '  allowed_endpoints: ["owner-phone"]',
        'asterisk: {}',
        'voice:',
        '  provider: "mock"',
        '  model: "mock-1"',
      ].join('\n'),
    );

    const r1 = runInit({ configPath, envPath, outDir });
    expect(r1.generatedSecrets).toHaveLength(3);
    const envFirst = fs.readFileSync(envPath, 'utf8');

    // Second run must keep all existing secrets intact.
    const r2 = runInit({ configPath, envPath, outDir });
    expect(r2.generatedSecrets).toHaveLength(0);
    expect(fs.readFileSync(envPath, 'utf8')).toBe(envFirst);

    const pjsip = fs.readFileSync(path.join(outDir, 'pjsip.conf'), 'utf8');
    // Default bridge mode binds 0.0.0.0 inside the isolated container while advertising sip.bind_address.
    expect(pjsip).toContain('bind=0.0.0.0:5060');
    expect(pjsip).toContain('external_signaling_address=10.0.0.10');
    expect(pjsip).toContain('external_media_address=10.0.0.10');
    expect(pjsip).toContain('dtmf_mode=rfc4733');
    expect(pjsip).toContain('rtp_timeout=30');
    expect(pjsip).toContain('allow=g722');

    const envSynced = fs.readFileSync(envPath, 'utf8');
    expect(envSynced).toContain('SIP_BIND_ADDRESS=10.0.0.10');
    expect(envSynced).toContain('RTP_PORT_START=10000');

    const rtp = fs.readFileSync(path.join(outDir, 'rtp.conf'), 'utf8');
    expect(rtp).toContain('rtpstart=10000');
    expect(rtp).toContain('rtpend=10020');

    // Host network_mode binds strictly to the literal IP (never 0.0.0.0) and renders direct_extensions without duplicating sip.extension.
    fs.writeFileSync(
      configPath,
      [
        'sip:',
        '  bind_address: "10.0.0.10"',
        '  allowed_endpoints: ["owner-phone"]',
        '  direct_extensions:',
        '    "100": "o/bot:ops"',
        '    "101": "o/bot:ops"',
        '    "102": "o/bot:build"',
        'asterisk:',
        '  network_mode: "host"',
        'voice:',
        '  provider: "mock"',
        '  model: "mock-1"',
      ].join('\n'),
    );
    const rHost = runInit({ configPath, envPath, outDir });
    expect(rHost.generatedSecrets).toHaveLength(0);
    const pjsipHost = fs.readFileSync(path.join(outDir, 'pjsip.conf'), 'utf8');
    expect(pjsipHost).toContain('bind=10.0.0.10:5060');
    expect(pjsipHost).not.toContain('0.0.0.0');
    const httpHost = fs.readFileSync(path.join(outDir, 'http.conf'), 'utf8');
    expect(httpHost).toContain('bindaddr=127.0.0.1');
    const extenConf = fs.readFileSync(path.join(outDir, 'extensions.conf'), 'utf8');
    expect(extenConf.match(/exten => 100,1,/g)).toHaveLength(1);
    expect(extenConf).toContain('exten => 101,1,NoOp(Orcaster inbound call)');
    expect(extenConf).toContain('exten => 102,1,NoOp(Orcaster inbound call)');

    // TLS transport fails closed when cert/key are missing and succeeds once both exist.
    const tlsDir = path.join(dir, 'tls-keys');
    fs.writeFileSync(
      configPath,
      [
        'sip:',
        '  bind_address: "10.0.0.10"',
        '  transport: "tls"',
        '  tls_keys_dir: "./tls-keys"',
        '  allowed_endpoints: ["owner-phone"]',
        'asterisk: {}',
        'voice:',
        '  provider: "mock"',
        '  model: "mock-1"',
      ].join('\n'),
    );
    expect(() => runInit({ configPath, envPath, outDir })).toThrow(/server\.crt/);
    fs.mkdirSync(tlsDir, { recursive: true });
    fs.writeFileSync(path.join(tlsDir, 'server.crt'), 'FAKE-CERT\n', 'utf8');
    fs.writeFileSync(path.join(tlsDir, 'server.key'), 'FAKE-KEY\n', 'utf8');
    expect(() => runInit({ configPath, envPath, outDir })).not.toThrow();
    const pjsipTls = fs.readFileSync(path.join(outDir, 'pjsip.conf'), 'utf8');
    expect(pjsipTls).toContain('protocol=tls');
    expect(pjsipTls).toContain('media_encryption=sdes');
  });
});
