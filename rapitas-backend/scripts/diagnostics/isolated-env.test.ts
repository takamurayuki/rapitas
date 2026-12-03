/**
 * isolated-env tests
 *
 * The isolated backend must not inherit the parent's database, data dir or
 * any RAPITAS_* switch, must never take the live ports, must refuse a profile
 * that came from another process, and must end itself after its TTL.
 */
import { describe, expect, test } from 'bun:test';
import {
  armSelfExit,
  assertProfileFromChild,
  assertUsablePort,
  buildIsolatedEnv,
  parseCpuLine,
  formatCpuLine,
  parseTtlArg,
  judgeRun,
  waitFor,
} from './isolated-env';

describe('buildIsolatedEnv', () => {
  const parentEnv = {
    PATH: 'C:\\bin',
    SystemRoot: 'C:\\Windows',
    DATABASE_URL: 'file:C:/live/rapitas.db',
    RAPITAS_DATA_DIR: 'C:/live/.data',
    RAPITAS_DB_PROVIDER: 'postgres',
    RAPITAS_ENABLE_SUBTASK_SPLIT: 'true',
    GITHUB_TOKEN: 'x',
    USERPROFILE: 'C:\\Users\\me',
  };
  const env = buildIsolatedEnv({
    parentEnv,
    tempRoot: 'T:/iso',
    port: 3917,
    execDir: 'B:/bun',
  });

  test('points the database and data dir into the temp root', () => {
    expect(env.DATABASE_URL).toBe('file:T:/iso/data/rapitas.db');
    expect(env.RAPITAS_DATA_DIR).toBe('T:/iso/data');
    expect(env.RAPITAS_DB_PROVIDER).toBe('sqlite');
    expect(env.RAPITAS_USER_DATABASE).toBe('off');
    expect(env.PORT).toBe('3917');
    expect(
      Object.keys(env)
        .filter((k) => k.startsWith('RAPITAS_'))
        .sort(),
    ).toEqual(['RAPITAS_DATA_DIR', 'RAPITAS_DB_PROVIDER', 'RAPITAS_USER_DATABASE']);
    expect(env.HOME).toBe('T:/iso/home');
    expect(env.USERPROFILE).toBe('T:/iso/home');
  });

  test('keeps OS basics and drops everything else from the parent', () => {
    // PATH is rebuilt so git, gh, node and claude are unreachable from the child.
    expect(env.PATH.split(';')).not.toContain('C:\\bin');
    expect(env.PATH.split(';')[0]).toBe('B:/bun');
    expect(env.PATH.split(';')).toContain('C:\\Windows\\System32');
    expect(env.SystemRoot).toBe('C:\\Windows');
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(env.RAPITAS_ENABLE_SUBTASK_SPLIT).toBeUndefined();
    expect(Object.values(env)).not.toContain('C:/live/.data');
    expect(Object.values(env)).not.toContain('file:C:/live/rapitas.db');
  });

  test('refuses a live port', () => {
    expect(() =>
      buildIsolatedEnv({
        parentEnv,
        tempRoot: 'T:/iso',
        port: 3001,
        execDir: 'B:/bun',
      }),
    ).toThrow();
  });
});

describe('assertUsablePort', () => {
  test.each([3000, 3001, 0, -1, 70000, 1.5])('rejects %p', (p) => {
    expect(() => assertUsablePort(p)).toThrow();
  });
  test('accepts the default', () => {
    expect(() => assertUsablePort(3917)).not.toThrow();
  });
});

describe('assertProfileFromChild', () => {
  test('passes when the profiled pid is the child', () => {
    expect(() => assertProfileFromChild({ pid: 10 }, 10)).not.toThrow();
  });
  test.each([[{ pid: 11 }], [{}], [null]])('fails for %p', (body) => {
    expect(() => assertProfileFromChild(body, 10)).toThrow();
  });
});

describe('cpu line', () => {
  test('round-trips the 10s CPU sample', () => {
    expect(parseCpuLine(formatCpuLine(23.456, 10_000))).toEqual({
      percentOfOneCore: 23.5,
      windowMs: 10000,
    });
    expect(parseCpuLine('noise')).toBeNull();
  });
});

describe('parseTtlArg', () => {
  test('reads --ttl seconds', () => {
    expect(parseTtlArg(['bun', 'child.ts', '--ttl', '180'])).toBe(180);
  });
  test.each([
    [[]],
    [['--ttl']],
    [['--ttl', '0']],
    [['--ttl', '-5']],
    [['--ttl', '1.5']],
    [['--ttl', '5abc']],
  ])('rejects %p', (argv) => {
    expect(parseTtlArg(argv)).toBeNull();
  });
});

describe('armSelfExit', () => {
  test('emits SIGINT at the TTL and force-exits after the grace period', () => {
    const timers: Array<{ ms: number; fn: () => void }> = [];
    const events: string[] = [];
    armSelfExit({
      ttlMs: 1000,
      graceMs: 200,
      setTimer: (fn, ms) => timers.push({ fn, ms }),
      emitStop: () => events.push('SIGINT'),
      exit: (code) => events.push(`exit:${code}`),
    });
    expect(timers.map((t) => t.ms)).toEqual([1000]);
    timers[0].fn();
    expect(events).toEqual(['SIGINT']);
    expect(timers.map((t) => t.ms)).toEqual([1000, 200]);
    timers[1].fn();
    expect(events).toEqual(['SIGINT', 'exit:0']);
  });
});

describe('judgeRun', () => {
  const good = {
    earlyFailure: null,
    operatorStatus: 200,
    refusals: { noHeader: 403, ui: 403, seconds26: 400 },
    childExitCode: 0,
    portFreeAfterExit: true,
  };

  test('passes only when every check holds', () => {
    expect(judgeRun(good)).toEqual([]);
  });

  test.each([
    [
      'a refusal that came back 200',
      { refusals: { noHeader: 200, ui: 403, seconds26: 400 } },
      'noHeader',
    ],
    ['ui let in', { refusals: { noHeader: 403, ui: 200, seconds26: 400 } }, 'ui'],
    ['seconds=26 accepted', { refusals: { noHeader: 403, ui: 403, seconds26: 200 } }, 'seconds26'],
    ['refusals never measured', { refusals: null }, 'refusals'],
    ['operator not 200', { operatorStatus: 403 }, 'operator'],
    ['operator never called', { operatorStatus: null }, 'operator'],
    ['child exited 1', { childExitCode: 1 }, 'exit'],
    ['child did not exit', { childExitCode: null }, 'exit'],
    ['port still bound', { portFreeAfterExit: false }, 'port'],
    ['an earlier step failed', { earlyFailure: 'boom' }, 'boom'],
  ])('fails for %s', (_label, over, needle) => {
    const failures = judgeRun({ ...good, ...over });
    expect(failures.length).toBeGreaterThan(0);
    expect(failures.join('\n')).toContain(needle);
  });
});

describe('waitFor', () => {
  function clock() {
    let t = 0;
    return { now: () => t, sleep: async (ms: number) => void (t += ms) };
  }

  test('returns ok as soon as the condition holds', async () => {
    const c = clock();
    let n = 0;
    const out = await waitFor(() => ++n >= 3, {
      timeoutMs: 10_000,
      isChildAlive: () => true,
      ...c,
    });
    expect(out).toBe('ok');
    expect(n).toBe(3);
  });

  test('stops with child-exited when the child ends while waiting', async () => {
    // Reproduces F2: CPU samples stop arriving because the child hit its TTL.
    const c = clock();
    const out = await waitFor(() => false, {
      timeoutMs: 600_000,
      isChildAlive: () => c.now() < 5_000,
      ...c,
    });
    expect(out).toBe('child-exited');
    expect(c.now()).toBeLessThan(10_000);
  });

  test('stops with timeout at the deadline even if the child stays up', async () => {
    const c = clock();
    const out = await waitFor(() => false, { timeoutMs: 3_000, isChildAlive: () => true, ...c });
    expect(out).toBe('timeout');
    expect(c.now()).toBeGreaterThanOrEqual(3_000);
    expect(c.now()).toBeLessThan(5_000);
  });

  test('a condition that throws counts as not yet true', async () => {
    const c = clock();
    let n = 0;
    const out = await waitFor(
      async () => {
        n += 1;
        if (n < 2) throw new Error('not listening');
        return true;
      },
      { timeoutMs: 10_000, isChildAlive: () => true, ...c },
    );
    expect(out).toBe('ok');
  });
});
