import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { OrcaHarnessAdapter } from '../src/harnesses/orca.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function createFakeOrca(dir: string, logPath: string): string {
  const script = path.join(dir, 'fake-orca.mjs');
  fs.writeFileSync(
    script,
    `
import fs from 'node:fs';
const args = process.argv.slice(2);
const stdin = fs.readFileSync(0, 'utf8');
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ args, stdin }) + '\\n');
const mode = process.env.FAKE_ORCA_MODE || 'ok';
if (args[0] === '--version') {
  process.stdout.write(mode === 'gnome' ? 'orca 46.0\\n' : '1.4.301\\n');
  process.exit(0);
}
if (args[0] === 'status') {
  console.log(JSON.stringify({ ok: true, result: { runtime: { reachable: mode !== 'down', state: mode === 'down' ? 'stopped' : 'ready' } } }));
} else if (args[0] === 'project' && args[1] === 'list') {
  console.log(JSON.stringify({ ok: true, result: { projects: [{ id: 'proj_1', displayName: 'app' }, { id: 'proj_2', displayName: 'secret' }] } }));
} else if (args[0] === 'agent' && args[1] === 'list') {
  console.log(JSON.stringify({ ok: true, result: { agents: [
    { orcaSessionId: 'orca_session_id:c1', kind: 'chat', agent: 'codex', state: 'done', repo: 'app', title: 'reviewer', updatedAt: 1700000000000 },
    { orcaSessionId: 'orca_session_id:t1', kind: 'terminal', agent: 'claude', state: 'blocked', repo: '/work/app', title: 'builder', updatedAt: 1700000001000 },
    { orcaSessionId: 'orca_session_id:s1', kind: 'chat', agent: 'codex', state: 'done', repo: 'secret', title: 'hidden' },
    { orcaSessionId: 'home1', kind: 'chat', agent: 'codex', state: 'done', repo: 'ops', title: 'ops' },
  ] } }));
} else if (args[0] === 'bot' && args[1] === 'list') {
  console.log(JSON.stringify({ ok: true, result: { bots: [{ name: 'ops', paused: false, specialty: 'CI and deploys' }, { name: 'build bot', paused: false }, { name: '--invalid', paused: false }, { name: 'muted', paused: true }] } }));
} else if (args[0] === 'bot' && args[1] === 'chats') {
  console.log(JSON.stringify({ ok: true, result: { bot: 'ops', chats: [
    { id: 'home1', title: 'Home', home: true, closed: false, lastActivityAt: 1700000002000, lastAsked: 'ping', lastSaid: 'pong' },
    { id: 'topic1', title: 'Release', home: false, closed: false, lastActivityAt: 1700000003000, lastAsked: 'ship?', lastSaid: null },
    { id: 'old1', title: 'Closed', home: false, closed: true },
  ] } }));
} else if (args[0] === 'agent' && args[1] === 'show') {
  const st = args[2].endsWith('t1') ? 'waiting' : 'working';
  console.log(JSON.stringify({ ok: true, result: { places: [{ state: st, updatedAt: 1700000005000 }] } }));
} else if (args[0] === 'agent' && args[1] === 'read') {
  console.log(JSON.stringify({ ok: true, result: { entries: [
    { role: 'user', text: 'looks good\\n[Payload: {"botAnswer":{}}]\\n[Reply: orca orchestration reply --id m1]\\n────────────\\n\\n[Agent mail. Status never wakes]' },
    { role: 'assistant', text: 'NO_REPLY' },
  ] } }));
} else if (args[0] === 'agent' && args[1] === 'send') {
  if (args.includes('--text') && args[args.indexOf('--text') + 1] === 'REFUSE') {
    console.log(JSON.stringify({ ok: false, error: { code: 'refused', message: 'busy' } }));
  } else if (args.includes('--text') && args[args.indexOf('--text') + 1] === 'CRASH') {
    process.stdout.write('not-json');
    process.exit(1);
  } else {
    console.log(JSON.stringify({ ok: true, result: { requestId: 'req-chat-1' } }));
  }
} else if (args[0] === 'orchestration' && args[1] === 'send') {
  console.log(JSON.stringify({ ok: true, result: { requestId: 'req-orch-1' } }));
} else if (args[0] === 'orchestration' && args[1] === 'request-show') {
  console.log(JSON.stringify({ ok: true, result: { state: 'completed' } }));
} else if (args[0] === 'agent' && args[1] === 'wait') {
  console.log(JSON.stringify({ ok: true, result: { state: 'timed_out' } }));
} else if (args[0] === 'search') {
  console.log(JSON.stringify({ ok: true, result: { hits: [
    { orcaSessionId: 'c1', title: 'reviewer', project: 'app', snippet: 'build cache fix' },
    { orcaSessionId: 's1', title: 'hidden', project: 'secret', snippet: 'secret build note' },
  ] } }));
}
`,
    'utf8',
  );
  return script;
}

describe('OrcaHarnessAdapter', () => {
  it('verifies binary version/reachability and discovers only allowlisted targets', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orcaster-orca-'));
    dirs.push(dir);
    const logPath = path.join(dir, 'calls.jsonl');
    const script = createFakeOrca(dir, logPath);
    const adapter = new OrcaHarnessAdapter({ id: 'o1', binary: process.execPath, prefixArgs: [script], environment: 'srv-a' });

    const ok = await adapter.verify();
    expect(ok).toEqual({ ok: true, version: '1.4.301' });

    expect(await adapter.listTargets([])).toEqual([]);

    // Without "bots" in allowedProjects, bots are hidden (fail-closed).
    const appOnly = await adapter.listTargets(['app']);
    expect(appOnly.map((t) => t.id).sort()).toEqual(['chat:orca_session_id:c1', 'term:orca_session_id:t1']);
    expect(appOnly.find((t) => t.id.startsWith('chat:'))?.capabilities.steer).toBe(true);
    expect(appOnly.find((t) => t.id.startsWith('term:'))?.capabilities.steer).toBe(false);

    // With "bots" included, home + open non-home chats appear (paused/closed excluded).
    const withBots = await adapter.listTargets(['app', 'bots']);
    expect(withBots.map((t) => t.id)).toContain('bot:ops');
    expect(withBots.map((t) => t.id)).toContain('bot:build bot');
    expect(withBots.map((t) => t.id)).toContain('botchat:ops:topic1');
    expect(withBots.map((t) => t.id)).not.toContain('bot:muted');
    expect(withBots.map((t) => t.id)).not.toContain('bot:--invalid');
    const opsHome = withBots.find((t) => t.id === 'bot:ops');
    expect(opsHome?.capabilities.steer).toBe(true);
    expect(opsHome?.name).toBe('ops (Home)');
    expect(opsHome?.kind).toBe('bot');
    expect(opsHome?.home).toBe(true);
    expect(opsHome?.specialty).toBe('CI and deploys');
    expect(opsHome?.state).toBe('done');
    expect(opsHome?.lastPreview).toBe('pong');
    const opsTopic = withBots.find((t) => t.id === 'botchat:ops:topic1');
    expect(opsTopic?.kind).toBe('bot-chat');
    expect(opsTopic?.parentBot).toBe('ops');
    expect(opsTopic?.lastPreview).toBe('ship?');

    // searchHistory filters out disallowed projects when "*" is not configured.
    const appHits = await adapter.searchHistory('cache', 5, ['app']);
    expect(appHits).toHaveLength(1);
    expect(appHits[0]?.targetId).toBe('chat:c1');
    expect(appHits[0]?.snippet).toContain('build cache fix');

    // Wildcard "*" includes all projects and active bots while deduplicating bot chat sessions and skipping paused bots.
    const all = await adapter.listTargets(['*']);
    expect(all.map((t) => t.id)).toContain('chat:orca_session_id:s1');
    expect(all.map((t) => t.id)).toContain('bot:ops');
    expect(all.map((t) => t.id)).not.toContain('chat:home1');
    expect(all.map((t) => t.id)).not.toContain('bot:muted');
  });

  it('routes chat vs terminal/bot sends cleanly, guards leading dash, maps states, and reconciles', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orcaster-orca-'));
    dirs.push(dir);
    const logPath = path.join(dir, 'calls.jsonl');
    const script = createFakeOrca(dir, logPath);
    const adapter = new OrcaHarnessAdapter({ id: 'o1', binary: process.execPath, prefixArgs: [script], environment: 'srv-a' });
    await adapter.listTargets(['app', 'bots']);

    const stTerm = await adapter.getStatus('term:orca_session_id:t1');
    expect(stTerm.state).toBe('waiting_for_input');
    expect(stTerm.lastOutputAt).toBeDefined();

    const r1 = await adapter.send('chat:orca_session_id:c1', '--leading-dash', 'k1');
    expect(r1).toEqual({ status: 'sent', receipt: 'agent:req-chat-1' });

    const r2 = await adapter.send('botchat:ops:topic1', 'ship release', 'k2');
    expect(r2).toEqual({ status: 'sent', receipt: 'agent:req-chat-1' });

    const rTerm = await adapter.send('term:orca_session_id:t1', 'ship terminal', 'k2b');
    expect(rTerm).toEqual({ status: 'sent', receipt: 'orch:req-orch-1' });

    expect(await adapter.send('chat:orca_session_id:c1', 'REFUSE', 'k3')).toEqual({ status: 'failed', reason: 'busy' });
    expect((await adapter.send('chat:orca_session_id:c1', 'CRASH', 'k4')).status).toBe('unknown');

    expect((await adapter.steer('chat:orca_session_id:c1', 'focus')).status).toBe('sent');
    expect((await adapter.steer('bot:ops', 'focus')).status).toBe('sent');
    expect((await adapter.steer('term:orca_session_id:t1', 'focus')).status).toBe('failed');

    expect(await adapter.read('chat:orca_session_id:c1', 5)).toEqual([{ role: 'user', text: 'looks good' }]);
    expect(await adapter.read('bot:ops', 1)).toEqual([{ role: 'user', text: 'looks good' }]);

    expect(await adapter.reconcile('orch:req-orch-1')).toEqual({ state: 'completed' });
    expect(await adapter.reconcile('agent:req-chat-1')).toEqual({ state: 'timed_out', detail: undefined });

    const calls = fs.readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { args: string[]; stdin: string });
    const chatSend = calls.find((c) => c.args[0] === 'agent' && c.args[1] === 'send')!;
    expect(chatSend.args).toContain('--environment');
    expect(chatSend.args[chatSend.args.indexOf('--text') + 1]).toBe(' --leading-dash');

    const orchSend = calls.find((c) => c.args[0] === 'orchestration' && c.args[1] === 'send')!;
    expect(orchSend.args).toContain('--on');
    expect(orchSend.args).not.toContain('--environment');
    expect(orchSend.args).toContain('--body-file');
    expect(orchSend.stdin).toBe('ship terminal');

    // Rejects GNOME Orca screen-reader banner cleanly.
    const gnomeScript = path.join(dir, 'gnome-orca.mjs');
    fs.writeFileSync(gnomeScript, 'console.log("orca 46.0");\n', 'utf8');
    const bad = new OrcaHarnessAdapter({ id: 'bad', binary: process.execPath, prefixArgs: [gnomeScript] });
    expect((await bad.verify()).ok).toBe(false);
  });
});
