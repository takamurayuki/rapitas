/**
 * isolated-result tests
 *
 * Covers the allow-list rebuild of the isolated diagnostic result (CodeQL js/http-to-file-access).
 */
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildIsolatedResult, collectAndSaveIsolatedResult } from './isolated-result';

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
    body: {
      pid: 42,
      seconds: 25,
      topFunctions: [
        { name: 'f', location: 'x.ts:1', selfMs: 1, selfPercent: 1.5, totalPercent: 2 },
      ],
    },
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

describe('response contracts (healthAtReady and operator.body)', () => {
  const body = (b: unknown) =>
    buildIsolatedResult({ ...base, operator: { status: 200, body: b } }).operator.body;
  const health = (h: unknown) => buildIsolatedResult({ ...base, healthAtReady: h }).healthAtReady;

  test.each([
    ['ready as a string', { ready: 'yes', status: 'ok' }, { ready: null, status: 'ok' }],
    ['status as a number', { ready: true, status: 123 }, { ready: true, status: null }],
    ['an unknown key', { ready: true, extra: 'unexpected' }, { ready: true }],
  ])('health: %s', (_name, input, expected) => {
    expect(health(input)).toEqual(expected);
  });

  test.each([
    ['pid as a string', { pid: '42' }, { pid: null }],
    ['seconds as a boolean', { seconds: false }, { seconds: null }],
    ['topFunctions as a string', { topFunctions: 'not-an-array' }, { topFunctions: null }],
    ['an unknown nested object', { pid: 42, extra: { arbitrary: 'value' } }, { pid: 42 }],
    [
      'unknown keys and wrong types inside list items',
      { topFunctions: [{ name: 'f', selfMs: 'x', pct: 1 }, 'junk', null] },
      { topFunctions: [{ name: 'f', selfMs: null }] },
    ],
    [
      'nested process with a wrong type and an extra key',
      { process: { cpuMs: 5, userMs: '1', evil: 1 } },
      { process: { cpuMs: 5, userMs: null } },
    ],
    [
      'heap.jsc null is kept',
      { heap: { jsc: null, process: { rss: 1, x: 2 } } },
      { heap: { jsc: null, process: { rss: 1 } } },
    ],
    [
      'stack frames keep only strings',
      { topStacks: [{ frames: ['a', 1, 'b'], percent: 2 }] },
      { topStacks: [{ frames: ['a', 'b'], percent: 2 }] },
    ],
  ])('profile body: %s', (_name, input, expected) => {
    expect(body(input)).toEqual(expected);
  });

  test('non-record bodies become null', () => {
    for (const bad of ['x', 5, [1], undefined]) expect(body(bad)).toBeNull();
  });

  test('strings are stripped of control characters and capped', () => {
    const out = body({ error: 'a\u0000b' + 'x'.repeat(5000) }) as { error: string };
    expect(out.error.startsWith('ab')).toBe(true);
    expect(out.error.length).toBeLessThanOrEqual(2000);
  });

  test('non-finite numbers become null', () => {
    expect(body({ pid: Infinity })).toEqual({ pid: null });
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
