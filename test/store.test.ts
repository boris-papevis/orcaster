import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DispatchStore } from '../src/store.js';

const dirs: string[] = [];
function tmpDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'orcaster-store-'));
  dirs.push(d);
  return d;
}

afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('DispatchStore', () => {
  it('converts pending dispatches to unknown across restart and never prunes unknown', async () => {
    const dir = tmpDir();
    const s1 = DispatchStore.open(dir);
    await s1.update((st) => {
      st.dispatches.push({
        id: '1',
        targetId: 'mock/reviewer',
        idempotencyKey: 'k1',
        summary: 'run tests',
        status: 'pending',
        reported: false,
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
      });
    });

    const s2 = DispatchStore.open(dir);
    expect(s2.list()[0]?.status).toBe('unknown');

    await s2.update((st) => {
      for (let i = 0; i < 150; i++) {
        st.dispatches.push({
          id: `t-${i}`,
          targetId: 'mock/reviewer',
          idempotencyKey: `kt-${i}`,
          summary: 'done',
          status: 'sent',
          reported: true,
          createdAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-01T00:00:00Z',
        });
      }
    });
    expect(s2.list().some((d) => d.id === '1' && d.status === 'unknown')).toBe(true);
    expect(s2.list().length).toBe(101);
  });

  it('fails closed on corrupt or missing state.json after initialization', () => {
    const dir = tmpDir();
    DispatchStore.open(dir);

    fs.writeFileSync(path.join(dir, 'state.json'), '{not-json', 'utf8');
    expect(() => DispatchStore.open(dir)).toThrow();

    fs.unlinkSync(path.join(dir, 'state.json'));
    expect(() => DispatchStore.open(dir)).toThrow(/missing after initialization/i);
  });
});
