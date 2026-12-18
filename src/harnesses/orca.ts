import path from 'node:path';
import { assertSafeId, assertSafeName, runSafe } from '../exec.js';
import type { HarnessAdapter, HarnessMessage, SearchHit, SendResult, Target, TargetStatus } from './types.js';

export interface OrcaAdapterConfig {
  id: string;
  binary: string;
  /** Optional leading args (e.g., script path in tests); never populated from config.yaml. */
  prefixArgs?: string[];
  environment?: string;
  timeoutMs?: number;
}

type OrcaLocator =
  | { kind: 'chat'; sessionId: string }
  | { kind: 'terminal'; sessionId: string }
  | { kind: 'bot'; botName: string; chatId?: string }
  | { kind: 'bot-chat'; botName: string; chatId: string };

interface OrcaEnvelope<T> {
  ok?: boolean;
  result?: T;
  error?: { code?: string; message?: string };
}

interface OrcaAgentRow {
  orcaSessionId?: string;
  kind?: string;
  agent?: string;
  state?: string;
  repo?: string;
  workspace?: string;
  title?: string;
  updatedAt?: number;
}

interface OrcaBotRow {
  name?: string;
  paused?: boolean;
  specialty?: string;
}

interface OrcaBotChatRow {
  id?: string;
  title?: string;
  lastActivityAt?: number;
  lastAsked?: string | null;
  lastSaid?: string | null;
  home?: boolean;
  closed?: boolean;
}

interface OrcaProjectRow {
  id?: string;
  displayName?: string;
}

function mapState(raw?: string): TargetStatus['state'] {
  switch (raw) {
    case 'working':
      return 'running';
    case 'blocked':
    case 'waiting':
      return 'waiting_for_input';
    case 'done':
      return 'done';
    case 'failed':
      return 'failed';
    default:
      return 'unknown';
  }
}

/** Avoids leading '-' argv parsing without rejecting natural messages starting with '-'. */
function safeTextArg(text: string): string {
  return text.startsWith('-') ? ` ${text}` : text;
}

function basenameLike(value?: string): string {
  if (!value) return '';
  const cleaned = value.replace(/\\/g, '/').replace(/\/+$/, '');
  const parts = cleaned.split('/');
  return parts[parts.length - 1] ?? '';
}

function toIso(epochMs?: number): string | undefined {
  if (typeof epochMs !== 'number' || !Number.isFinite(epochMs) || epochMs <= 0) return undefined;
  return new Date(epochMs).toISOString();
}

function cleanOrcaEntryText(raw: string): string {
  let text = raw;
  const markers = ['\n[Payload:', '\n[Reply: orca orchestration', '\n[Agent mail.'];
  let cut = text.length;
  for (const m of markers) {
    const idx = text.indexOf(m);
    if (idx !== -1 && idx < cut) cut = idx;
  }
  if (cut < text.length) {
    text = text.slice(0, cut).replace(/\n─{10,}\s*$/, '');
  }
  return text.trim();
}

export class OrcaHarnessAdapter implements HarnessAdapter {
  readonly id: string;
  private readonly locators = new Map<string, OrcaLocator>();
  private readonly timeoutMs: number;
  private readonly remoteEnv?: string;

  private readonly prefixArgs: string[];

  constructor(private readonly cfg: OrcaAdapterConfig) {
    this.id = cfg.id;
    this.prefixArgs = cfg.prefixArgs ?? [];
    this.timeoutMs = cfg.timeoutMs ?? 15_000;
    this.remoteEnv = cfg.environment && cfg.environment !== 'local' ? assertSafeId(cfg.environment, 'environment') : undefined;
  }

  private envArgs(): string[] {
    return this.remoteEnv ? ['--environment', this.remoteEnv] : [];
  }

  private onArgs(): string[] {
    return this.remoteEnv ? ['--on', this.remoteEnv] : [];
  }

  private async execJson<T>(args: string[], stdin?: string): Promise<{ ok: true; data: T } | { ok: false; code?: string; reason: string; ambiguous: boolean }> {
    const res = await runSafe({
      binary: this.cfg.binary,
      args: [...this.prefixArgs, ...args],
      stdin,
      timeoutMs: this.timeoutMs,
      concurrencyKey: `orca:${this.id}`,
      maxConcurrent: 4,
    });
    if (res.timedOut) {
      return { ok: false, reason: 'timeout', ambiguous: true };
    }
    let env: OrcaEnvelope<T>;
    try {
      env = JSON.parse(res.stdout) as OrcaEnvelope<T>;
    } catch {
      return { ok: false, reason: res.stderr.trim() || `invalid_json_exit_${res.code}`, ambiguous: true };
    }
    if (env.ok === true && env.result !== undefined) {
      return { ok: true, data: env.result };
    }
    const code = env.error?.code;
    const reason = env.error?.message ?? code ?? `exit_${res.code}`;
    const definitiveRefusal = new Set([
      'refused',
      'invalid_params',
      'invalid_argument',
      'bad_request',
      'missing_param',
      'missing_from',
      'missing_caller',
      'not_found',
      'not_permitted',
      'capability_denied',
      'server_mail_unsupported',
    ]);
    const isPreflightRefusal = reason.includes('Could not determine the calling terminal');
    return { ok: false, code, reason, ambiguous: !isPreflightRefusal && (!code || !definitiveRefusal.has(code)) };
  }

  /** Verifies the configured binary is real Orca CLI (not GNOME Orca screen reader) and reachable. */
  async verify(): Promise<{ ok: boolean; version?: string; detail?: string }> {
    const base = path.basename(this.cfg.binary).toLowerCase();
    if (base === 'orca' && !path.isAbsolute(this.cfg.binary)) {
      return { ok: false, detail: 'bare "orca" is unsafe on Linux; pin absolute path (e.g. orca-ide)' };
    }
    const ver = await runSafe({ binary: this.cfg.binary, args: [...this.prefixArgs, '--version'], timeoutMs: 5_000 });
    const version = ver.stdout.trim();
    if (ver.code !== 0 || !/^\d+\.\d+\.\d+/.test(version)) {
      return { ok: false, detail: `unexpected --version output: ${version || ver.stderr.trim()}` };
    }
    const st = await this.execJson<{ runtime?: { reachable?: boolean; state?: string } }>(['status', ...this.envArgs(), '--json']);
    if (!st.ok) return { ok: false, version, detail: st.reason };
    if (st.data.runtime?.reachable === false) {
      return { ok: false, version, detail: `runtime unreachable (${st.data.runtime.state ?? 'unknown'})` };
    }
    return { ok: true, version };
  }

  async listTargets(allowedProjects: string[]): Promise<Target[]> {
    if (allowedProjects.length === 0) return [];
    const allowAll = allowedProjects.includes('*');
    const allowedLower = new Set(allowedProjects.map((p) => p.toLowerCase()));
    const canonicalByKey = new Map<string, string>();
    for (const p of allowedProjects) {
      if (p !== '*') canonicalByKey.set(p.toLowerCase(), p);
    }

    const [projRes, botsRes, agentsRes] = await Promise.all([
      this.execJson<{ projects?: OrcaProjectRow[] }>(['project', 'list', ...this.envArgs(), '--json']),
      this.execJson<{ bots?: OrcaBotRow[] }>(['bot', 'list', ...this.envArgs(), '--json']),
      this.execJson<{ agents?: OrcaAgentRow[] }>(['agent', 'list', ...this.envArgs(), '--json']),
    ]);
    if (projRes.ok) {
      for (const p of projRes.data.projects ?? []) {
        const idMatch = p.id && canonicalByKey.get(p.id.toLowerCase());
        const nameMatch = p.displayName && canonicalByKey.get(p.displayName.toLowerCase());
        const canonical = idMatch || nameMatch || (allowAll ? p.displayName || p.id : undefined);
        if (canonical) {
          if (p.id) canonicalByKey.set(p.id.toLowerCase(), canonical);
          if (p.displayName) canonicalByKey.set(p.displayName.toLowerCase(), canonical);
        }
      }
    }

    const targets: Target[] = [];
    const seenBotChatIds = new Set<string>();
    const pausedBotNames = new Set<string>();

    // Bots are exposed when "*" is enabled or explicitly allowlisted ("bots" or the exact bot name).
    const allowedBots: Array<{ safeBotName: string; botProject: string; specialty?: string }> = [];
    if (botsRes.ok) {
      for (const b of botsRes.data.bots ?? []) {
        if (!b.name) continue;
        if (b.paused) {
          pausedBotNames.add(b.name.toLowerCase());
          continue;
        }
        const botProject = allowAll
          ? 'bots'
          : allowedLower.has(b.name.toLowerCase())
            ? canonicalByKey.get(b.name.toLowerCase())!
            : allowedLower.has('bots')
              ? canonicalByKey.get('bots')!
              : null;
        if (!botProject) continue;

        try {
          const specialty = b.specialty?.replace(/\s+/g, ' ').trim().slice(0, 160) || undefined;
          allowedBots.push({ safeBotName: assertSafeName(b.name, 'botName'), botProject, specialty });
        } catch {
          continue;
        }
      }
    }

    const botChatResults = await Promise.all(
      allowedBots.map(async (entry) => ({
        ...entry,
        chatsRes: await this.execJson<{ chats?: OrcaBotChatRow[] }>([
          'bot',
          'chats',
          '--bot',
          entry.safeBotName,
          ...this.envArgs(),
          '--json',
        ]),
      })),
    );

    const agentStateById = new Map<string, TargetStatus['state']>();
    if (agentsRes.ok) {
      for (const a of agentsRes.data.agents ?? []) {
        if (!a.orcaSessionId) continue;
        const st = mapState(a.state);
        agentStateById.set(a.orcaSessionId, st);
        agentStateById.set(a.orcaSessionId.replace(/^orca_session_id:/, ''), st);
      }
    }

    const previewFromChat = (c?: OrcaBotChatRow): string | undefined => {
      if (!c) return undefined;
      for (const raw of [c.lastSaid, c.lastAsked]) {
        if (!raw) continue;
        const cleaned = cleanOrcaEntryText(raw).replace(/\s+/g, ' ').trim();
        if (cleaned && cleaned !== 'NO_REPLY') return cleaned.slice(0, 200);
      }
      return undefined;
    };

    for (const { safeBotName, botProject, specialty, chatsRes } of botChatResults) {
      const chats = chatsRes.ok ? (chatsRes.data.chats ?? []) : [];
      const homeChat = chats.find((c) => c.id && !c.closed && c.home) ?? chats.find((c) => c.id && !c.closed);
      const homeId = `bot:${safeBotName}`;
      this.locators.set(homeId, { kind: 'bot', botName: safeBotName, chatId: homeChat?.id });
      targets.push({
        id: homeId,
        name: `${safeBotName} (Home)`,
        project: botProject,
        kind: 'bot',
        home: true,
        specialty,
        lastActivityAt: homeChat?.lastActivityAt,
        state: homeChat?.id ? agentStateById.get(homeChat.id) : undefined,
        lastPreview: previewFromChat(homeChat),
        capabilities: { independent: true, nativeRetry: true, steer: Boolean(homeChat?.id), cancel: false },
      });

      const subchats = chats
        .filter((c) => Boolean(c.id) && !c.closed && !c.home)
        .sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0));
      for (const c of chats) {
        if (c.id) seenBotChatIds.add(c.id);
      }
      for (const c of subchats) {
        if (!c.id) continue;
        const cid = `botchat:${safeBotName}:${c.id}`;
        this.locators.set(cid, { kind: 'bot-chat', botName: safeBotName, chatId: c.id });
        targets.push({
          id: cid,
          name: `${safeBotName}/${c.title?.trim() || c.id}`,
          project: botProject,
          kind: 'bot-chat',
          parentBot: safeBotName,
          lastActivityAt: c.lastActivityAt,
          state: agentStateById.get(c.id),
          lastPreview: previewFromChat(c),
          capabilities: { independent: true, nativeRetry: true, steer: true, cancel: false },
        });
      }
    }

    const sessionTargets: Target[] = [];
    if (agentsRes.ok) {
      for (const a of agentsRes.data.agents ?? []) {
        if (!a.orcaSessionId) continue;
        const bareId = a.orcaSessionId.replace(/^orca_session_id:/, '');
        if (seenBotChatIds.has(a.orcaSessionId) || seenBotChatIds.has(bareId)) continue;
        const candidates = [a.repo, a.workspace, basenameLike(a.repo), basenameLike(a.workspace)]
          .filter((v): v is string => Boolean(v))
          .map((v) => v.toLowerCase());
        if (candidates.some((c) => pausedBotNames.has(c))) continue;
        const matchedKey = candidates.find((c) => canonicalByKey.has(c));
        const project = matchedKey
          ? canonicalByKey.get(matchedKey)!
          : allowAll
            ? basenameLike(a.repo) || basenameLike(a.workspace) || 'default'
            : null;
        if (!project) continue;
        const isChat = a.kind === 'chat';
        const id = `${isChat ? 'chat' : 'term'}:${a.orcaSessionId}`;
        this.locators.set(id, { kind: isChat ? 'chat' : 'terminal', sessionId: a.orcaSessionId });
        sessionTargets.push({
          id,
          name: a.title?.trim() || `${a.agent ?? 'agent'}-${a.orcaSessionId.slice(-6)}`,
          project,
          kind: isChat ? 'chat' : 'terminal',
          lastActivityAt: a.updatedAt,
          state: mapState(a.state),
          capabilities: { independent: true, nativeRetry: true, steer: isChat, cancel: false },
        });
      }
    }
    sessionTargets.sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0));
    targets.push(...sessionTargets);

    return targets;
  }

  private resolveLocator(targetId: string): OrcaLocator {
    const cached = this.locators.get(targetId);
    if (cached) return cached;
    if (targetId.startsWith('chat:')) return { kind: 'chat', sessionId: targetId.slice(5) };
    if (targetId.startsWith('term:')) return { kind: 'terminal', sessionId: targetId.slice(5) };
    if (targetId.startsWith('bot:')) return { kind: 'bot', botName: targetId.slice(4) };
    if (targetId.startsWith('botchat:')) {
      const rest = targetId.slice(8);
      const sep = rest.lastIndexOf(':');
      if (sep > 0) return { kind: 'bot-chat', botName: rest.slice(0, sep), chatId: rest.slice(sep + 1) };
    }
    throw new Error(`Unknown Orca target ID: ${targetId}`);
  }

  private async resolveChatSessionId(loc: OrcaLocator): Promise<string | undefined> {
    if (loc.kind === 'chat') return loc.sessionId;
    if (loc.kind === 'bot-chat') return loc.chatId;
    if (loc.kind !== 'bot') return undefined;
    if (loc.chatId) return loc.chatId;
    const bot = assertSafeName(loc.botName, 'botName');
    const res = await this.execJson<{ chats?: OrcaBotChatRow[] }>(['bot', 'chats', '--bot', bot, ...this.envArgs(), '--json']);
    if (!res.ok) return undefined;
    const chats = res.data.chats ?? [];
    const home = chats.find((c) => c.id && !c.closed && c.home) ?? chats.find((c) => c.id && !c.closed);
    if (home?.id) {
      this.locators.set(`bot:${bot}`, { kind: 'bot', botName: bot, chatId: home.id });
      return home.id;
    }
    return undefined;
  }

  async getStatus(targetId: string): Promise<TargetStatus> {
    const loc = this.resolveLocator(targetId);
    const observedAt = new Date().toISOString();
    const sessionId = loc.kind === 'terminal' ? loc.sessionId : await this.resolveChatSessionId(loc);
    if (!sessionId) return { state: 'unknown', observedAt, detail: 'chat_not_found' };
    const sid = assertSafeId(sessionId, 'sessionId');
    const res = await this.execJson<{ places?: Array<{ state?: string; updatedAt?: number }> }>([
      'agent',
      'show',
      sid,
      ...this.envArgs(),
      '--json',
    ]);
    if (!res.ok) return { state: 'unreachable', observedAt, detail: res.reason };
    const place = res.data.places?.[0];
    if (!place) return { state: 'unknown', observedAt, detail: 'closed_or_not_found' };
    return { state: mapState(place.state), observedAt, lastOutputAt: toIso(place.updatedAt) };
  }

  async read(targetId: string, limit: number): Promise<HarnessMessage[]> {
    const loc = this.resolveLocator(targetId);
    const bounded = Math.max(1, Math.min(100, Math.floor(limit)));
    const fetchLimit = Math.min(100, bounded + 3);
    const sessionId = loc.kind === 'terminal' ? loc.sessionId : await this.resolveChatSessionId(loc);
    if (!sessionId) return [];
    const sid = assertSafeId(sessionId, 'sessionId');
    const res = await this.execJson<{ entries?: Array<{ role?: string; text?: string }> }>([
      'agent',
      'read',
      sid,
      '--limit',
      String(fetchLimit),
      ...this.envArgs(),
      '--json',
    ]);
    if (!res.ok) throw new Error(res.reason);
    const cleaned: HarnessMessage[] = [];
    for (const e of res.data.entries ?? []) {
      if (typeof e.text !== 'string') continue;
      const text = cleanOrcaEntryText(e.text);
      if (!text || text === 'NO_REPLY') continue;
      cleaned.push({ role: e.role ?? 'assistant', text });
    }
    return cleaned.slice(-bounded);
  }

  async searchHistory(query: string, limit: number, allowedProjects: string[]): Promise<SearchHit[]> {
    const trimmed = query.trim();
    if (!trimmed || allowedProjects.length === 0) return [];
    const bounded = Math.max(1, Math.min(20, Math.floor(limit)));
    const res = await this.execJson<Record<string, unknown>>([
      'search',
      '--query',
      safeTextArg(trimmed),
      '--limit',
      String(bounded),
      ...this.envArgs(),
      '--json',
    ]);
    if (!res.ok || res.data.kind === 'unavailable') return [];
    const rawHits = Array.isArray(res.data.hits)
      ? res.data.hits
      : Array.isArray(res.data.results)
        ? res.data.results
        : Array.isArray(res.data.sessions)
          ? res.data.sessions
          : [];
    const allowAll = allowedProjects.includes('*');
    const allowedLower = new Set(allowedProjects.map((p) => p.toLowerCase()));
    const out: SearchHit[] = [];
    for (const item of rawHits) {
      if (!item || typeof item !== 'object') continue;
      const row = item as Record<string, unknown>;
      const proj =
        typeof row.project === 'string'
          ? row.project
          : typeof row.repo === 'string'
            ? basenameLike(row.repo)
            : undefined;
      if (!allowAll && (!proj || !allowedLower.has(proj.toLowerCase()))) continue;
      const rawSnippet =
        typeof row.snippet === 'string'
          ? row.snippet
          : typeof row.preview === 'string'
            ? row.preview
            : typeof row.text === 'string'
              ? row.text
              : typeof row.title === 'string'
                ? row.title
                : '';
      const snippet = cleanOrcaEntryText(rawSnippet).replace(/\s+/g, ' ').trim();
      if (!snippet) continue;
      const sid =
        typeof row.orcaSessionId === 'string'
          ? `chat:${row.orcaSessionId}`
          : typeof row.sessionId === 'string'
            ? `chat:${row.sessionId}`
            : undefined;
      out.push({
        targetId: sid,
        title: typeof row.title === 'string' ? row.title : undefined,
        project: proj,
        snippet: snippet.slice(0, 260),
        updatedAt: typeof row.updatedAt === 'number' ? toIso(row.updatedAt) : typeof row.updatedAt === 'string' ? row.updatedAt : undefined,
      });
      if (out.length >= bounded) break;
    }
    return out;
  }

  async send(targetId: string, text: string, _idempotencyKey: string): Promise<SendResult> {
    const loc = this.resolveLocator(targetId);
    const chatSessionId = await this.resolveChatSessionId(loc);
    if (chatSessionId) {
      const sid = assertSafeId(chatSessionId, 'sessionId');
      const res = await this.execJson<{ requestId?: string; request_id?: string; id?: string }>([
        'agent',
        'send',
        '--id',
        sid,
        '--text',
        safeTextArg(text),
        ...this.envArgs(),
        '--json',
      ]);
      if (!res.ok) return { status: res.ambiguous ? 'unknown' : 'failed', reason: res.reason };
      const reqId = res.data.requestId ?? res.data.request_id ?? res.data.id;
      return { status: 'sent', receipt: reqId ? `agent:${reqId}` : undefined };
    }

    const subject = text.replace(/\s+/g, ' ').trim().slice(0, 64) || 'Voice instruction';
    const to = loc.kind === 'terminal' || loc.kind === 'chat' ? assertSafeId(loc.sessionId, 'sessionId') : `bot:${assertSafeName(loc.botName, 'botName')}`;
    const args = ['orchestration', 'send', '--to', to, '--subject', safeTextArg(subject), '--body-file', '-', '--type', 'handoff'];
    if (loc.kind === 'bot-chat') args.push('--chat', assertSafeId(loc.chatId, 'chatId'));
    args.push(...this.onArgs(), '--json');

    const res = await this.execJson<{ requestId?: string; request_id?: string; id?: string }>(args, text);
    if (!res.ok) return { status: res.ambiguous ? 'unknown' : 'failed', reason: res.reason };
    const reqId = res.data.requestId ?? res.data.request_id ?? res.data.id;
    return { status: 'sent', receipt: reqId ? `orch:${reqId}` : undefined };
  }

  async steer(targetId: string, text: string): Promise<SendResult> {
    const loc = this.resolveLocator(targetId);
    const chatSessionId = await this.resolveChatSessionId(loc);
    if (!chatSessionId) return { status: 'failed', reason: 'steering is supported only for chat sessions' };
    const sid = assertSafeId(chatSessionId, 'sessionId');
    const res = await this.execJson<{ requestId?: string; request_id?: string }>([
      'agent',
      'send',
      '--id',
      sid,
      '--text',
      safeTextArg(text),
      '--now',
      ...this.envArgs(),
      '--json',
    ]);
    if (!res.ok) return { status: res.ambiguous ? 'unknown' : 'failed', reason: res.reason };
    const reqId = res.data.requestId ?? res.data.request_id;
    return { status: 'sent', receipt: reqId ? `agent:${reqId}` : undefined };
  }

  async reconcile(receipt: string): Promise<{ state: string; detail?: string }> {
    if (receipt.startsWith('orch:')) {
      const id = assertSafeId(receipt.slice(5), 'requestId');
      const res = await this.execJson<{ state?: string; status?: string }>([
        'orchestration',
        'request-show',
        '--request',
        id,
        ...this.onArgs(),
        '--json',
      ]);
      if (!res.ok) return { state: 'unknown', detail: res.reason };
      return { state: res.data.state ?? res.data.status ?? 'unknown' };
    }
    if (receipt.startsWith('agent:')) {
      const id = assertSafeId(receipt.slice(6), 'requestId');
      const res = await this.execJson<{ state?: string; status?: string; outcome?: string }>([
        'agent',
        'wait',
        id,
        '--timeout',
        '1',
        ...this.envArgs(),
        '--json',
      ]);
      if (!res.ok) return { state: 'unknown', detail: res.reason };
      return { state: res.data.state ?? res.data.status ?? 'unknown', detail: res.data.outcome };
    }
    return { state: 'unknown', detail: 'unrecognized_receipt' };
  }
}
