/**
 * test-tmpdir tests
 *
 * Every Windows test run must put its scratch files (mkdtemp(tmpdir()) SQLite
 * databases and their journals) under one rapitas-owned folder, so a single
 * Defender exclusion covers them; the folder must not grow without bound.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { applyTestTmpdir, pruneStaleEntries, resolveTestTmpRoot } from './test-tmpdir-core';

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

  test('a missing root is not an error', () => {
    expect(() =>
      pruneStaleEntries(join(tmpdir(), 'no-such-root-xyz'), Date.now(), DAY),
    ).not.toThrow();
  });
});

describe('the preload', () => {
  test.skipIf(process.platform !== 'win32')('this Windows run already uses ~/.rapitas/tmp', () => {
    expect(tmpdir().toLowerCase()).toContain(join('.rapitas', 'tmp'));
  });
});
