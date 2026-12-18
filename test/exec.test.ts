import { describe, expect, it } from 'vitest';
import { assertNonFlagArg, assertSafeId, assertSafeName, runSafe } from '../src/exec.js';

describe('exec.ts safety wrapper', () => {
  it('validates IDs and rejects leading-dash argv values', () => {
    expect(assertSafeId('orca_session_id:abc-123', 'id')).toBe('orca_session_id:abc-123');
    expect(() => assertSafeId('--flag', 'id')).toThrow();
    expect(() => assertSafeId('a; rm -rf /', 'id')).toThrow();
    expect(() => assertNonFlagArg('--now', 'text')).toThrow();
    expect(assertNonFlagArg('run tests', 'text')).toBe('run tests');
    expect(assertSafeName('build bot', 'botName')).toBe('build bot');
    expect(assertSafeName('bot élan', 'botName')).toBe('bot élan');
    expect(() => assertSafeName('--bad', 'botName')).toThrow();
    expect(() => assertSafeName('   ', 'botName')).toThrow();
    expect(() => assertSafeName('line\nbreak', 'botName')).toThrow();
  });

  it('rejects relative binary paths and scrubs inherited secrets from env', async () => {
    await expect(runSafe({ binary: 'node', args: ['-v'] })).rejects.toThrow(/absolute/i);
    process.env.ORCASTER_TEST_SECRET = 'should-not-leak';
    try {
      const res = await runSafe({
        binary: process.execPath,
        args: ['-e', 'process.stdout.write(String(process.env.ORCASTER_TEST_SECRET))'],
      });
      expect(res.code).toBe(0);
      expect(res.stdout).toBe('undefined');
    } finally {
      delete process.env.ORCASTER_TEST_SECRET;
    }
  });
});
