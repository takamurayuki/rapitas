/**
 * presave-scan.test (task 1778)
 *
 * The secret scan checks and reads each file through one open handle. Real
 * temporary files; `node:fs/promises` is wrapped only to record calls and
 * inject failures.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { constants, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fakeGithubToken } from './catalog-repo.fixture';

type Op = 'open' | 'handle.stat' | 'handle.readFile' | 'handle.close';

// Copied before mocking: reading the module afterwards would return the wrappers.
const real = { ...(await import('node:fs/promises')) };
const calls: string[] = [];
const openFlags: unknown[] = [];
const failures = new Map<Op, string>();
let afterOpen: ((path: string) => void) | null = null;

function inject(op: Op): void {
  calls.push(op);
  const code = failures.get(op);
  if (code) throw Object.assign(new Error(`injected ${code}`), { code });
}

mock.module('node:fs/promises', () => ({
  ...real,
  stat: async (path: string) => {
    calls.push('path.stat');
    return real.stat(path);
  },
  readFile: async (path: string, encoding: BufferEncoding) => {
    calls.push('path.readFile');
    return real.readFile(path, encoding);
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
      readFile: async (encoding: BufferEncoding) => {
        inject('handle.readFile');
        return handle.readFile(encoding);
      },
      close: async () => {
        // Really close first, so an injected failure leaks no descriptor.
        await handle.close();
        inject('handle.close');
      },
    };
  },
}));

const { scanForSecrets } = await import('./presave-scan');

const wt = mkdtempSync(join(tmpdir(), 'presave-scan-'));
const LEAK = `export const t = '${fakeGithubToken()}';\n`;
const HANDLE_READ = ['open', 'handle.stat', 'handle.readFile', 'handle.close'];

beforeEach(() => {
  writeFileSync(join(wt, 'leak.ts'), LEAK);
  calls.length = 0;
  openFlags.length = 0;
  failures.clear();
  afterOpen = null;
});
afterAll(() => rmSync(wt, { recursive: true, force: true }));

describe('scanForSecrets reads through one handle', () => {
  test('stats and reads the opened handle, never the path', async () => {
    expect(await scanForSecrets(wt, ['leak.ts'])).toEqual(['leak.ts']);
    expect(calls).toEqual(HANDLE_READ);
  });

  test('opens read-only and non-blocking, so a FIFO cannot hang the scan', async () => {
    await scanForSecrets(wt, ['leak.ts']);
    expect(openFlags).toEqual([constants.O_RDONLY | (constants.O_NONBLOCK ?? 0)]);
  });

  test.each(['open', 'handle.stat', 'handle.readFile'] as const)(
    'ENOENT from %s leaves the file out without throwing',
    async (op) => {
      failures.set(op, 'ENOENT');
      expect(await scanForSecrets(wt, ['leak.ts'])).toEqual([]);
      expect(calls.filter((c) => c === 'handle.close')).toHaveLength(op === 'open' ? 0 : 1);
    },
  );

  test.each(['open', 'handle.stat', 'handle.readFile'] as const)(
    'EACCES from %s leaves the file out',
    async (op) => {
      failures.set(op, 'EACCES');
      expect(await scanForSecrets(wt, ['leak.ts'])).toEqual([]);
    },
  );

  test('a file deleted after open is still scanned from the handle', async () => {
    afterOpen = (path) => rmSync(path);
    expect(await scanForSecrets(wt, ['leak.ts'])).toEqual(['leak.ts']);
  });

  test('a failing close does not change the result or throw', async () => {
    failures.set('handle.close', 'EIO');
    expect(await scanForSecrets(wt, ['leak.ts'])).toEqual(['leak.ts']);
  });

  test('a missing file in the middle does not stop the later ones', async () => {
    writeFileSync(join(wt, 'clean.ts'), 'export const ok = 1;\n');
    expect(await scanForSecrets(wt, ['clean.ts', 'gone.ts', 'leak.ts'])).toEqual(['leak.ts']);
    expect(calls.filter((c) => c === 'handle.close')).toHaveLength(2);
  });

  test('a file over 512KB is not read and its handle is closed', async () => {
    writeFileSync(join(wt, 'big.ts'), LEAK + 'x'.repeat(512 * 1024));
    expect(await scanForSecrets(wt, ['big.ts'])).toEqual([]);
    expect(calls).toEqual(['open', 'handle.stat', 'handle.close']);
  });

  test('a file of exactly 512KB is still scanned', async () => {
    writeFileSync(join(wt, 'edge.ts'), LEAK + 'x'.repeat(512 * 1024 - LEAK.length));
    expect(await scanForSecrets(wt, ['edge.ts'])).toEqual(['edge.ts']);
  });

  test('a directory or an empty file carries no hit', async () => {
    mkdirSync(join(wt, 'dir.ts'), { recursive: true });
    writeFileSync(join(wt, 'empty.ts'), '');
    expect(await scanForSecrets(wt, ['dir.ts', 'empty.ts'])).toEqual([]);
  });

  test('a secret file name is reported without opening; the example name is not', async () => {
    writeFileSync(join(wt, '.env.example'), 'KEY=\n');
    const opened: string[] = [];
    afterOpen = (path) => opened.push(basename(path));
    expect(await scanForSecrets(wt, ['.env', '.env.example'])).toEqual(['.env']);
    expect(opened).not.toContain('.env');
  });

  test('no files, no hits and nothing opened', async () => {
    expect(await scanForSecrets(wt, [])).toEqual([]);
    expect(calls).toEqual([]);
  });
});
