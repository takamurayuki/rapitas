/**
 * self-review-evidence.race.test (task 1778)
 *
 * The cited file is checked and read through one open handle, so it cannot be
 * swapped between the two. Real temporary files; `fs/promises` is wrapped only
 * to record calls and inject failures.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { createHash } from 'crypto';
import { constants, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

type Op = 'open' | 'handle.stat' | 'handle.readFile' | 'handle.close';

// Copied before mocking: reading the module afterwards would return the wrappers.
const real = { ...(await import('fs/promises')) };
const calls: string[] = [];
const openFlags: unknown[] = [];
const failures = new Map<Op, string>();
let afterOpen: ((path: string) => void) | null = null;

function inject(op: Op): void {
  calls.push(op);
  const code = failures.get(op);
  if (code) throw Object.assign(new Error(`injected ${code}`), { code });
}

mock.module('fs/promises', () => ({
  ...real,
  stat: async (path: string) => {
    calls.push('path.stat');
    return real.stat(path);
  },
  readFile: async (path: string) => {
    calls.push('path.readFile');
    return real.readFile(path);
  },
  open: async (path: string, flags: number) => {
    openFlags.push(flags);
    inject('open');
    const handle = await real.open(path, flags);
    afterOpen?.(path);
    return {
      stat: async () => {
        inject('handle.stat');
        return handle.stat();
      },
      readFile: async () => {
        inject('handle.readFile');
        return handle.readFile();
      },
      close: async () => {
        // Really close first, so an injected failure leaks no descriptor.
        await handle.close();
        inject('handle.close');
      },
    };
  },
}));

const { checkLocation, readFileState } = await import('./self-review-evidence');

const wt = mkdtempSync(join(tmpdir(), 'sr-evidence-race-'));
const BODY = 'one\ntwo\n';
const HASH = createHash('sha256').update(BODY).digest('hex');
const HANDLE_READ = ['open', 'handle.stat', 'handle.readFile', 'handle.close'];

beforeEach(() => {
  writeFileSync(join(wt, 'a.ts'), BODY);
  calls.length = 0;
  openFlags.length = 0;
  failures.clear();
  afterOpen = null;
});
afterAll(() => rmSync(wt, { recursive: true, force: true }));

describe('evidence reads go through one handle', () => {
  test('checkLocation stats and reads the opened handle, never the path', async () => {
    expect(await checkLocation(wt, 'a.ts', 2)).toBe(HASH);
    expect(calls).toEqual(HANDLE_READ);
  });

  test('readFileState stats and reads the opened handle, never the path', async () => {
    expect(await readFileState(wt, 'a.ts')).toEqual({ state: 'ok', hash: HASH });
    expect(calls).toEqual(HANDLE_READ);
  });

  test('opens read-only and non-blocking, so a FIFO cannot hang the check', async () => {
    await readFileState(wt, 'a.ts');
    expect(openFlags).toEqual([constants.O_RDONLY | (constants.O_NONBLOCK ?? 0)]);
  });

  test.each(['open', 'handle.stat', 'handle.readFile'] as const)(
    'ENOENT from %s is missing / null without throwing',
    async (op) => {
      failures.set(op, 'ENOENT');
      expect(await checkLocation(wt, 'a.ts', 1)).toBeNull();
      expect(await readFileState(wt, 'a.ts')).toEqual({ state: 'missing' });
      const closes = calls.filter((c) => c === 'handle.close').length;
      expect(closes).toBe(op === 'open' ? 0 : 2);
    },
  );

  test.each(['open', 'handle.stat', 'handle.readFile'] as const)(
    'EACCES from %s is unreadable',
    async (op) => {
      failures.set(op, 'EACCES');
      expect(await checkLocation(wt, 'a.ts', 1)).toBeNull();
      expect(await readFileState(wt, 'a.ts')).toEqual({ state: 'unreadable' });
    },
  );

  test('a file deleted after open is still read from the handle', async () => {
    afterOpen = (path) => rmSync(path);
    expect(await readFileState(wt, 'a.ts')).toEqual({ state: 'ok', hash: HASH });
  });

  test('an oversized file is not read and its handle is closed', async () => {
    writeFileSync(join(wt, 'big.ts'), 'x'.repeat(2 * 1024 * 1024 + 1));
    expect(await readFileState(wt, 'big.ts')).toEqual({ state: 'ok', hash: 'too_large' });
    expect(calls).toEqual(['open', 'handle.stat', 'handle.close']);
  });

  test('a file of exactly 2MB is still read', async () => {
    const edge = 'x'.repeat(2 * 1024 * 1024);
    writeFileSync(join(wt, 'edge.ts'), edge);
    const hash = createHash('sha256').update(edge).digest('hex');
    expect(await readFileState(wt, 'edge.ts')).toEqual({ state: 'ok', hash });
  });

  test('a path replaced after open still yields the opened file', async () => {
    afterOpen = (path) => {
      rmSync(path);
      writeFileSync(path, 'replaced\n');
    };
    expect(await readFileState(wt, 'a.ts')).toEqual({ state: 'ok', hash: HASH });
  });

  test('a failing close does not change the result or throw', async () => {
    failures.set('handle.close', 'EIO');
    expect(await readFileState(wt, 'a.ts')).toEqual({ state: 'ok', hash: HASH });
    expect(await checkLocation(wt, 'a.ts', 1)).toBe(HASH);
  });

  test('concurrent checks of the same file each close their own handle', async () => {
    const results = await Promise.all([checkLocation(wt, 'a.ts', 1), checkLocation(wt, 'a.ts', 2)]);
    expect(results).toEqual([HASH, HASH]);
    expect(calls.filter((c) => c === 'handle.close')).toHaveLength(2);
  });
});
