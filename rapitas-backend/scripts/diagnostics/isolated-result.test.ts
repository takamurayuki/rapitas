/**
 * isolated-result tests
 *
 * Covers the allow-list rebuild of the isolated diagnostic result (CodeQL js/http-to-file-access).
 */
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildIsolatedResult,
  sanitizeJsonValue,
  collectAndSaveIsolatedResult,
} from './isolated-result';

const base = {
  childPid: 42,
  port: 3917,
  tempRoot: '/tmp/x',
  ttlSeconds: 180,
  withSse: false,
  readyAfterMs: 1200,
  healthAtReady: { ready: true, status: 'ok' },
  operator: {
    status: 200,
    body: { pid: 42, seconds: 25, topFunctions: [{ name: 'f', pct: 1.5 }] },
  },
  refusals: { noHeader: 403, ui: 403, seconds26: 400 },
  childExitCode: 0,
  cpu: [{ atMs: 10, phase: 'idle', percentOfOneCore: 3.2 }],
  portFreeAfterExit: true,
  logTail: ['a', 'b'],
  spawnRelatedLines: ['git ENOENT'],
  failures: [] as string[],
  ok: true,
};

describe('buildIsolatedResult', () => {
  test('keeps a well-formed observation unchanged', () => {
    expect(buildIsolatedResult(base)).toEqual(base);
  });

  test('falls back for malformed child responses', () => {
    const r = buildIsolatedResult({
      ...base,
      healthAtReady: [1, 2] as unknown,
      operator: { status: 'x' as unknown as number, body: null },
      refusals: 'nope' as unknown as null,
      cpu: 'bad' as unknown as [],
      logTail: 'bad' as unknown as string[],
      childPid: '1' as unknown as number,
    });
    expect(r.healthAtReady).toBeNull();
    expect(r.operator).toEqual({ status: null, body: null });
    expect(r.refusals).toBeNull();
    expect(r.cpu).toEqual([]);
    expect(r.logTail).toEqual([]);
    expect(r.childPid).toBeNull();
  });

  test('strips control characters from log lines and caps their length', () => {
    const r = buildIsolatedResult({
      ...base,
      logTail: ['ok\u0000line\u001b[31m', 'x'.repeat(5000), 7 as unknown as string],
    });
    expect(r.logTail[0]).toBe('okline[31m');
    expect(r.logTail[1].length).toBeLessThanOrEqual(2000);
    expect(r.logTail).toHaveLength(2);
  });

  test('keeps every failure, not just the last 40', () => {
    const failures = Array.from({ length: 60 }, (_, i) => `f${i}`);
    expect(buildIsolatedResult({ ...base, failures }).failures).toEqual(failures);
  });

  test('drops unknown keys supplied by the child response', () => {
    const r = buildIsolatedResult({ ...base, extra: 'secret' } as typeof base);
    expect('extra' in r).toBe(false);
  });
});

describe('sanitizeJsonValue', () => {
  test('rebuilds nested values and drops functions, symbols and bigint', () => {
    const out = sanitizeJsonValue({ a: [1, 'b\u0007', true, null, () => 1, 3n] });
    expect(out).toEqual({ a: [1, 'b', true, null, null, null] });
  });

  test('bounds depth and array length', () => {
    let deep: unknown = 'leaf';
    for (let i = 0; i < 30; i++) deep = { n: deep };
    expect(JSON.stringify(sanitizeJsonValue(deep))).not.toContain('leaf');
    const arr = sanitizeJsonValue(Array.from({ length: 5000 }, (_, i) => i)) as unknown[];
    expect(arr.length).toBeLessThanOrEqual(1000);
  });

  test('replaces non-finite numbers with null', () => {
    expect(sanitizeJsonValue([Infinity, NaN, 2])).toEqual([null, null, 2]);
  });
});

describe('collectAndSaveIsolatedResult (entry of profile-isolated-run.ts)', () => {
  const inTemp = async (run: (out: string) => Promise<void>) => {
    const dir = mkdtempSync(join(tmpdir(), 'isolated-result-'));
    try {
      await run(join(dir, 'result.json'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const read = (out: string) => JSON.parse(readFileSync(out, 'utf8')) as Record<string, unknown>;

  test('collectAndSaveIsolatedResult writes only allowed keys', async () => {
    await inTemp(async (out) => {
      const saved = await collectAndSaveIsolatedResult(out, async () => ({
        ...base,
        injected: 'x',
      }));
      const parsed = read(out);
      expect(Object.keys(parsed).sort()).toEqual(Object.keys(buildIsolatedResult(base)).sort());
      expect(parsed.injected).toBeUndefined();
      expect(saved).toEqual(parsed as never);
    });
  });

  test('falls back for malformed child responses', async () => {
    await inTemp(async (out) => {
      await collectAndSaveIsolatedResult(out, async () => ({
        ...base,
        healthAtReady: [1],
        operator: { status: 'x', body: [1, 2] },
        refusals: null,
        cpu: 'bad',
      }));
      const parsed = read(out);
      expect(parsed.healthAtReady).toBeNull();
      expect(parsed.operator).toEqual({ status: null, body: null });
      expect(parsed.cpu).toEqual([]);
    });
  });

  test('strips control characters from log lines', async () => {
    await inTemp(async (out) => {
      await collectAndSaveIsolatedResult(out, async () => ({
        ...base,
        logTail: ['a\u0000b\u001b'],
      }));
      expect(read(out).logTail).toEqual(['ab']);
    });
  });

  test('writes nothing when collecting fails', async () => {
    await inTemp(async (out) => {
      await expect(
        collectAndSaveIsolatedResult(out, async () => {
          throw new Error('child gone');
        }),
      ).rejects.toThrow('child gone');
      expect(existsSync(out)).toBe(false);
    });
  });

  test('profile-isolated-run.ts calls collectAndSaveIsolatedResult exactly once', () => {
    const src = readFileSync(join(import.meta.dir, 'profile-isolated-run.ts'), 'utf8');
    expect(src.match(/collectAndSaveIsolatedResult\(outPath,/g)).toHaveLength(1);
    expect(src).not.toMatch(/writeFile\(/);
  });
});
