import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

const dispatchSchema = z
  .object({
    id: z.string().min(1),
    targetId: z.string().min(1),
    idempotencyKey: z.string().min(1),
    summary: z.string().min(1),
    status: z.enum(['pending', 'sent', 'failed', 'unknown']),
    receipt: z.string().optional(),
    reason: z.string().optional(),
    reported: z.boolean().default(false),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .strict();

const stateSchema = z
  .object({
    schemaVersion: z.literal(1),
    dispatches: z.array(dispatchSchema),
  })
  .strict();

export type DispatchRecord = z.infer<typeof dispatchSchema>;
export type PersistedState = z.infer<typeof stateSchema>;

const MAX_TERMINAL_RECORDS = 100;

function fsyncDirBestEffort(dir: string): void {
  try {
    const fd = fs.openSync(dir, 'r');
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // Some non-POSIX filesystems (e.g. Windows) do not allow opening a directory for fsync.
  }
}

export class DispatchStore {
  private readonly statePath: string;
  private readonly sentinelPath: string;
  private state: PersistedState;
  private writeChain: Promise<void> = Promise.resolve();

  private constructor(private readonly dataDir: string, initial: PersistedState) {
    this.statePath = path.join(dataDir, 'state.json');
    this.sentinelPath = path.join(dataDir, '.initialized');
    this.state = initial;
  }

  /**
   * Opens data/state.json. Fails closed if the file is corrupt or disappeared
   * after initial creation (never silently resets to an empty store).
   */
  static open(dataDir: string): DispatchStore {
    fs.mkdirSync(dataDir, { recursive: true });
    const statePath = path.join(dataDir, 'state.json');
    const sentinelPath = path.join(dataDir, '.initialized');

    if (fs.existsSync(statePath)) {
      const raw = fs.readFileSync(statePath, 'utf8');
      const parsed = stateSchema.parse(JSON.parse(raw));
      // Any dispatch stuck in 'pending' across a crash has an unknown outcome.
      let changed = false;
      const now = new Date().toISOString();
      for (const d of parsed.dispatches) {
        if (d.status === 'pending') {
          d.status = 'unknown';
          d.reason = 'gateway_restarted_mid_dispatch';
          d.updatedAt = now;
          changed = true;
        }
      }
      const store = new DispatchStore(dataDir, parsed);
      if (changed) store.persistSync();
      return store;
    }

    if (fs.existsSync(sentinelPath)) {
      throw new Error(`State file missing after initialization: ${statePath} (failing closed)`);
    }

    const store = new DispatchStore(dataDir, { schemaVersion: 1, dispatches: [] });
    store.persistSync();
    fs.writeFileSync(sentinelPath, '1\n', 'utf8');
    fsyncDirBestEffort(dataDir);
    return store;
  }

  list(): readonly DispatchRecord[] {
    return this.state.dispatches;
  }

  listOpen(): DispatchRecord[] {
    return this.state.dispatches.filter((d) => d.status === 'unknown' || (d.status === 'sent' && !d.reported));
  }

  findByIdempotencyKey(key: string): DispatchRecord | undefined {
    return this.state.dispatches.find((d) => d.idempotencyKey === key);
  }

  async update<T>(mutator: (state: PersistedState) => T): Promise<T> {
    let result!: T;
    const run = this.writeChain.then(() => {
      result = mutator(this.state);
      this.prune();
      this.persistSync();
    });
    this.writeChain = run.catch(() => {});
    await run;
    return result;
  }

  async flush(): Promise<void> {
    await this.writeChain;
  }

  private prune(): void {
    const keep: DispatchRecord[] = [];
    const terminal: DispatchRecord[] = [];
    for (const d of this.state.dispatches) {
      if (d.status === 'pending' || d.status === 'unknown' || (d.status === 'sent' && !d.reported)) {
        keep.push(d);
      } else {
        terminal.push(d);
      }
    }
    const recentTerminal = terminal.slice(-MAX_TERMINAL_RECORDS);
    this.state.dispatches = [...recentTerminal, ...keep];
  }

  private persistSync(): void {
    const tmp = path.join(this.dataDir, `state.json.tmp.${process.pid}`);
    const payload = `${JSON.stringify(this.state, null, 2)}\n`;
    const fd = fs.openSync(tmp, 'w', 0o600);
    try {
      fs.writeFileSync(fd, payload, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, this.statePath);
    fsyncDirBestEffort(this.dataDir);
  }
}
