/**
 * keyring-guard.test
 *
 * Unit tests for the descriptor-number probe, with the platform and the
 * open/close calls injected so every case runs on any OS.
 */
import { describe, it, expect } from 'bun:test';
import { checkKeyringAccess, KEYRING_FD_LIMIT, KEYRING_FD_PROBE_COUNT } from './keyring-guard';

/** Fake descriptor table: `open` returns the given numbers in order. */
function fakeTable(next: (index: number) => number) {
  const opened: number[] = [];
  const closed: number[] = [];
  return {
    opened,
    closed,
    deps: {
      platform: 'linux' as const,
      open: () => {
        const fd = next(opened.length);
        opened.push(fd);
        return fd;
      },
      close: (fd: number) => {
        closed.push(fd);
      },
    },
  };
}

describe('checkKeyringAccess', () => {
  it('uses the select() limit and probes several descriptors', () => {
    expect(KEYRING_FD_LIMIT).toBe(1024);
    expect(KEYRING_FD_PROBE_COUNT).toBe(16);
  });

  it('allows when the highest probed number is 1023', () => {
    const table = fakeTable((i) => 1023 - (KEYRING_FD_PROBE_COUNT - 1) + i);
    expect(checkKeyringAccess(table.deps)).toEqual({ allowed: true });
    expect(table.opened.at(-1)).toBe(1023);
    expect(table.opened).toHaveLength(KEYRING_FD_PROBE_COUNT);
    expect(table.closed).toEqual(table.opened);
  });

  it('denies at exactly 1024 and names the number', () => {
    const table = fakeTable(() => 1024);
    const result = checkKeyringAccess(table.deps);
    expect(result.allowed).toBe(false);
    if (!result.allowed) expect(result.reason).toContain('1024');
    expect(table.opened).toHaveLength(1);
    expect(table.closed).toEqual(table.opened);
  });

  it('denies when only a later probe reaches the limit (a hole at a low number)', () => {
    const table = fakeTable((i) => (i === 0 ? 5 : 1024));
    expect(checkKeyringAccess(table.deps).allowed).toBe(false);
    expect(table.closed).toEqual([5, 1024]);
  });

  it.each(['win32', 'darwin'] as const)('allows on %s without opening anything', (platform) => {
    const table = fakeTable(() => 5000);
    expect(checkKeyringAccess({ ...table.deps, platform })).toEqual({ allowed: true });
    expect(table.opened).toHaveLength(0);
  });

  it('denies when open fails, reports the code and closes what it opened', () => {
    const table = fakeTable((i) => {
      if (i === 3) throw Object.assign(new Error('too many open files'), { code: 'EMFILE' });
      return 10 + i;
    });
    const result = checkKeyringAccess(table.deps);
    expect(result.allowed).toBe(false);
    if (!result.allowed) expect(result.reason).toContain('EMFILE');
    expect(table.closed).toEqual([10, 11, 12]);
  });

  it('keeps closing the other descriptors when one close fails', () => {
    const table = fakeTable((i) => 10 + i);
    const attempted: number[] = [];
    const result = checkKeyringAccess({
      ...table.deps,
      close: (fd: number) => {
        attempted.push(fd);
        throw new Error('EBADF');
      },
    });
    expect(result).toEqual({ allowed: true });
    expect(attempted).toEqual(table.opened);
  });

  it('works with the real open/close on the host platform', () => {
    expect(checkKeyringAccess()).toEqual({ allowed: true });
  });
});
