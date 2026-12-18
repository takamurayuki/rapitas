/**
 * test-tmpdir tests
 *
 * Every Windows test run must put its scratch files (mkdtemp(tmpdir()) SQLite
 * databases and their journals) under one rapitas-owned folder, so a single
 * Defender exclusion covers them; the folder must not grow without bound.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  applyTestTmpdir,
  pruneStaleEntries,
  resolveTestTmpRoot,
  setupTestTmpdir,
} from './test-tmpdir-core';

const HOME = 'C:\\Users\\someone';

describe('resolveTestTmpRoot', () => {
  test('Windows runs use ~/.rapitas/tmp', () => {
    expect(resolveTestTmpRoot({}, 'win32', HOME)).toBe(join(HOME, '.rapitas', 'tmp'));
  });

  test('other platforms keep the system temp (Defender does not apply)', () => {
    expect(resolveTestTmpRoot({}, 'linux', '/home/someone')).toBeNull();
  });

  test('RAPITAS_TEST_TMPDIR overrides, and "off" disables', () => {
    expect(resolveTestTmpRoot({ RAPITAS_TEST_TMPDIR: 'D:\\t' }, 'win32', HOME)).toBe('D:\\t');
    expect(resolveTestTmpRoot({ RAPITAS_TEST_TMPDIR: 'off' }, 'win32', HOME)).toBeNull();
  });
});

describe('applyTestTmpdir', () => {
  test('points TEMP, TMP and TMPDIR at the root so os.tmpdir() follows', () => {
    const env: Record<string, string | undefined> = {};
    applyTestTmpdir(env, 'C:\\r\\tmp');
    expect(env.TEMP).toBe('C:\\r\\tmp');
    expect(env.TMP).toBe('C:\\r\\tmp');
    expect(env.TMPDIR).toBe('C:\\r\\tmp');
  });
});

describe('pruneStaleEntries', () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
  });
  const DAY = 24 * 60 * 60 * 1000;

  test('removes entries older than the age limit and keeps fresh ones', () => {
    const root = mkdtempSync(join(tmpdir(), 'prune-'));
    roots.push(root);
    const now = Date.now();
    const old = join(root, 'old-run');
    const fresh = join(root, 'fresh-run');
    mkdirSync(old);
    writeFileSync(join(old, 'test.db'), 'x');
    mkdirSync(fresh);
    const past = new Date(now - 2 * DAY);
    utimesSync(old, past, past);

    pruneStaleEntries(root, now, DAY);

    expect(existsSync(old)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
  });

  test('runs at most once per interval (marker file)', () => {
    const root = mkdtempSync(join(tmpdir(), 'prune-'));
    roots.push(root);
    const now = Date.now();
    expect(pruneStaleEntries(root, now, DAY)).toBe(true);
    const old = join(root, 'old-run');
    mkdirSync(old);
    const past = new Date(now - 2 * DAY);
    utimesSync(old, past, past);
    expect(pruneStaleEntries(root, now + 1000, DAY)).toBe(false);
    expect(existsSync(old)).toBe(true);
  });

  const HOUR = 60 * 60 * 1000;
  const makeRoot = (): string => {
    const root = mkdtempSync(join(tmpdir(), 'prune-'));
    roots.push(root);
    return root;
  };
  const setMarker = (root: string, now: number, ageMs: number): string => {
    const marker = join(root, '.last-prune');
    writeFileSync(marker, String(now - ageMs));
    const at = new Date(now - ageMs);
    utimesSync(marker, at, at);
    return marker;
  };

  test('prunes when no marker exists', () => {
    const root = makeRoot();
    const now = Date.now();
    expect(pruneStaleEntries(root, now, DAY)).toBe(true);
    expect(readFileSync(join(root, '.last-prune'), 'utf8')).toBe(String(now));
  });

  test('prunes at exactly the interval and rewrites the marker', () => {
    const root = makeRoot();
    const now = Date.now();
    const marker = setMarker(root, now, HOUR);
    expect(pruneStaleEntries(root, now, DAY)).toBe(true);
    expect(readFileSync(marker, 'utf8')).toBe(String(now));
  });

  test('skips when marker is fresh and leaves it untouched', () => {
    const root = makeRoot();
    const now = Date.now();
    const marker = setMarker(root, now, HOUR - 1000);
    const before = readFileSync(marker, 'utf8');
    expect(pruneStaleEntries(root, now, DAY)).toBe(false);
    expect(readFileSync(marker, 'utf8')).toBe(before);
  });

  test('survives an unwritable marker', () => {
    const root = makeRoot();
    mkdirSync(join(root, '.last-prune')); // a directory cannot be opened for writing
    const old = join(root, 'old-run');
    mkdirSync(old);
    const past = new Date(Date.now() - 2 * DAY);
    utimesSync(old, past, past);
    expect(pruneStaleEntries(root, Date.now(), DAY)).toBe(true);
    expect(existsSync(old)).toBe(false);
  });

  test('reads marker mtime through one handle (in-place rewrite keeps the file identity)', () => {
    const root = makeRoot();
    const now = Date.now();
    const marker = setMarker(root, now, HOUR);
    const before = statSync(marker).ino;
    expect(pruneStaleEntries(root, now, DAY)).toBe(true);
    expect(statSync(marker).ino).toBe(before);
    expect(readFileSync(marker, 'utf8')).toBe(String(now));
  });

  test('keeps using the opened marker when the path is replaced right after open', () => {
    const root = makeRoot();
    const now = Date.now();
    const marker = setMarker(root, now, HOUR);
    const replaced = join(root, 'replaced-marker');
    const result = pruneStaleEntries(root, now, DAY, () => {
      // Swap the path for a fresh file while the original handle stays open.
      renameSync(marker, join(root, 'original-marker'));
      writeFileSync(marker, 'REPLACED');
      writeFileSync(replaced, 'unused');
    });
    expect(result).toBe(true); // decided from the original (stale) marker, not the replacement
    expect(readFileSync(marker, 'utf8')).toBe('REPLACED'); // not rewritten through the path
    expect(readFileSync(join(root, 'original-marker'), 'utf8')).toBe(String(now));
  });

  test('prunes once per interval even if the marker is replaced after the prune', () => {
    const root = makeRoot();
    const now = Date.now();
    expect(pruneStaleEntries(root, now, DAY)).toBe(true);
    const marker = join(root, '.last-prune');
    rmSync(marker);
    writeFileSync(marker, String(now));
    expect(pruneStaleEntries(root, now + 1000, DAY)).toBe(false);
    expect(readFileSync(marker, 'utf8')).toBe(String(now));
  });

  test('returns false for a missing root', () => {
    expect(pruneStaleEntries(join(tmpdir(), 'no-such-root-xyz'), Date.now(), DAY)).toBe(false);
  });
});

describe('the preload', () => {
  test('setupTestTmpdir prunes leftovers and writes the marker', () => {
    const root = mkdtempSync(join(tmpdir(), 'setup-'));
    try {
      const old = join(root, 'old-run');
      mkdirSync(old);
      const past = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
      utimesSync(old, past, past);
      const env: Record<string, string | undefined> = { RAPITAS_TEST_TMPDIR: root };
      expect(setupTestTmpdir(env, process.platform, tmpdir())).toBe(root);
      expect(env.TEMP).toBe(root);
      expect(existsSync(old)).toBe(false);
      expect(readFileSync(join(root, '.last-prune'), 'utf8')).toMatch(/^\d+$/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform !== 'win32')('this Windows run already uses ~/.rapitas/tmp', () => {
    expect(tmpdir().toLowerCase()).toContain(join('.rapitas', 'tmp'));
  });
});
