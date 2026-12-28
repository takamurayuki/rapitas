import { describe, test, expect, mock, afterAll } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { classifyFailures, triageTestFailures } from './test-triage';
import type { MeasuredFileResult } from './test-triage-measured';
import { parseNodeTapFailures } from './node-test-runner';

describe('classifyFailures', () => {
  test('splits currently-failing files into pre-existing and new', () => {
    const result = classifyFailures(
      ['a.test.ts', 'b.test.ts', 'c.test.ts'],
      new Set(['a.test.ts']),
    );
    expect(result.preExisting).toEqual(['a.test.ts']);
    expect(result.newFailures).toEqual(['b.test.ts', 'c.test.ts']);
  });

  test('returns empty arrays when nothing is currently failing', () => {
    expect(classifyFailures([], new Set(['a.test.ts']))).toEqual({
      preExisting: [],
      newFailures: [],
    });
  });

  test('classifies everything as new when the baseline set is empty', () => {
    expect(classifyFailures(['a.test.ts'], new Set())).toEqual({
      preExisting: [],
      newFailures: ['a.test.ts'],
    });
  });

  test('classifies everything as pre-existing when all are in the baseline', () => {
    expect(
      classifyFailures(['a.test.ts', 'b.test.ts'], new Set(['a.test.ts', 'b.test.ts'])),
    ).toEqual({ preExisting: ['a.test.ts', 'b.test.ts'], newFailures: [] });
  });
});

describe('triageTestFailures', () => {
  test('returns empty classification immediately when scopedTestFiles is empty', async () => {
    const result = await triageTestFailures('/root', '/workdir', []);
    expect(result).toEqual({ preExisting: [], newFailures: [] });
  });

  test('returns empty classification when nothing is currently failing', async () => {
    const isTestFileFailingFn = mock(() => Promise.resolve(false));
    const result = await triageTestFailures('/root', '/workdir', ['a.test.ts'], {
      isTestFileFailingFn,
    });
    expect(result).toEqual({ preExisting: [], newFailures: [] });
    expect(isTestFileFailingFn).toHaveBeenCalledTimes(1);
  });

  test('returns null when the merge-base commit cannot be resolved', async () => {
    const result = await triageTestFailures('/root', '/workdir', ['a.test.ts'], {
      isTestFileFailingFn: () => Promise.resolve(true),
      resolveBaseCommitFn: () => Promise.resolve(null),
    });
    expect(result).toBeNull();
  });

  test('returns null when the main repo root cannot be resolved', async () => {
    const result = await triageTestFailures('/root', '/workdir', ['a.test.ts'], {
      isTestFileFailingFn: () => Promise.resolve(true),
      resolveBaseCommitFn: () => Promise.resolve('abcdef'),
      getMainRepoRootFn: () => Promise.resolve(null),
    });
    expect(result).toBeNull();
  });

  test('returns null when creating the baseline worktree fails, and does not attempt removal', async () => {
    const removeWorktreeFn = mock(() => Promise.resolve());
    const result = await triageTestFailures('/root', '/workdir', ['a.test.ts'], {
      isTestFileFailingFn: () => Promise.resolve(true),
      resolveBaseCommitFn: () => Promise.resolve('abcdef'),
      getMainRepoRootFn: () => Promise.resolve('/main-repo'),
      createWorktreeFn: () => Promise.resolve(false),
      removeWorktreeFn,
      retryDelayMs: 0,
    });
    expect(result).toBeNull();
    expect(removeWorktreeFn).not.toHaveBeenCalled();
  });

  test('returns null when baseline setup fails, but still removes the worktree', async () => {
    const removeWorktreeFn = mock(() => Promise.resolve());
    const result = await triageTestFailures('/root', '/workdir', ['a.test.ts'], {
      isTestFileFailingFn: () => Promise.resolve(true),
      resolveBaseCommitFn: () => Promise.resolve('abcdef'),
      getMainRepoRootFn: () => Promise.resolve('/main-repo'),
      createWorktreeFn: () => Promise.resolve(true),
      setupWorktreeFn: () => Promise.resolve(false),
      removeWorktreeFn,
      retryDelayMs: 0,
    });
    expect(result).toBeNull();
    expect(removeWorktreeFn).toHaveBeenCalledTimes(1);
  });

  test('classifies a file as new when it does not exist in the baseline (existsSync false)', async () => {
    const removeWorktreeFn = mock(() => Promise.resolve());
    // isTestFileFailingFn is only used for the CURRENT-worktree check here
    // (existsSync gates the baseline check before isFailing would be called
    // against the baseline path) — return true so it's in currentFailing.
    const result = await triageTestFailures('/root/proj', '/workdir', ['a.test.ts'], {
      isTestFileFailingFn: () => Promise.resolve(true),
      resolveBaseCommitFn: () => Promise.resolve('abcdef'),
      getMainRepoRootFn: () => Promise.resolve('/main-repo'),
      createWorktreeFn: () => Promise.resolve(true),
      setupWorktreeFn: () => Promise.resolve(true),
      removeWorktreeFn,
    });
    // The baseline file path (under a randomly-named .worktrees/triage-* dir)
    // will never exist on the real filesystem in this test, so it's treated
    // as newly-added by the agent -> a new failure, not pre-existing.
    expect(result).toEqual({ preExisting: [], newFailures: ['a.test.ts'] });
    expect(removeWorktreeFn).toHaveBeenCalledTimes(1);
  });

  test('propagates an unexpected error as null (fail-safe) and still cleans up', async () => {
    const removeWorktreeFn = mock(() => Promise.resolve());
    const result = await triageTestFailures('/root', '/workdir', ['a.test.ts'], {
      isTestFileFailingFn: () => Promise.resolve(true),
      resolveBaseCommitFn: () => Promise.resolve('abcdef'),
      getMainRepoRootFn: () => Promise.resolve('/main-repo'),
      createWorktreeFn: () => Promise.reject(new Error('boom')),
      removeWorktreeFn,
    });
    expect(result).toBeNull();
  });

  test('a rejecting removeWorktreeFn does not throw out of triageTestFailures', async () => {
    const result = await triageTestFailures('/root/proj', '/workdir', ['a.test.ts'], {
      isTestFileFailingFn: () => Promise.resolve(true),
      resolveBaseCommitFn: () => Promise.resolve('abcdef'),
      getMainRepoRootFn: () => Promise.resolve('/main-repo'),
      createWorktreeFn: () => Promise.resolve(true),
      setupWorktreeFn: () => Promise.resolve(true),
      removeWorktreeFn: () => Promise.reject(new Error('cleanup failed')),
    });
    expect(result).toEqual({ preExisting: [], newFailures: ['a.test.ts'] });
  });
});

// Task 659: a transient worktree-create / setup failure must be retried once
// before the triage gives up (null = indeterminate), and the retry must not
// leak a second baseline worktree or remove the wrong directory.
describe('triageTestFailures — baseline infra retries (task 659)', () => {
  const infra = {
    isTestFileFailingFn: () => Promise.resolve(true),
    resolveBaseCommitFn: () => Promise.resolve('abcdef'),
    getMainRepoRootFn: () => Promise.resolve('/main-repo'),
    retryDelayMs: 0,
  };

  test('worktree creation failing once then succeeding classifies normally, under a fresh dir', async () => {
    const createWorktreeFn = mock((_root: string, _dir: string, _commit: string) =>
      Promise.resolve(createWorktreeFn.mock.calls.length >= 2),
    );
    const removeWorktreeFn = mock(() => Promise.resolve());
    const result = await triageTestFailures('/root/proj', '/workdir', ['a.test.ts'], {
      ...infra,
      createWorktreeFn,
      setupWorktreeFn: () => Promise.resolve(true),
      removeWorktreeFn,
    });
    expect(result).toEqual({ preExisting: [], newFailures: ['a.test.ts'] });
    expect(createWorktreeFn).toHaveBeenCalledTimes(2);
    const [firstDir, secondDir] = createWorktreeFn.mock.calls.map((c) => c[1]);
    expect(secondDir).not.toBe(firstDir);
    // Cleanup targets the directory that was actually created (the 2nd), once.
    expect(removeWorktreeFn).toHaveBeenCalledTimes(1);
    expect(removeWorktreeFn.mock.calls[0]?.[1]).toBe(secondDir);
  });

  test('worktree creation failing twice returns null (indeterminate) without cleanup', async () => {
    const createWorktreeFn = mock(() => Promise.resolve(false));
    const removeWorktreeFn = mock(() => Promise.resolve());
    const result = await triageTestFailures('/root/proj', '/workdir', ['a.test.ts'], {
      ...infra,
      createWorktreeFn,
      setupWorktreeFn: () => Promise.resolve(true),
      removeWorktreeFn,
    });
    expect(result).toBeNull();
    expect(createWorktreeFn).toHaveBeenCalledTimes(2);
    expect(removeWorktreeFn).not.toHaveBeenCalled();
  });

  test('setup failing once then succeeding classifies normally on the same dir', async () => {
    const createWorktreeFn = mock(() => Promise.resolve(true));
    const setupWorktreeFn = mock((_dir: string) =>
      Promise.resolve(setupWorktreeFn.mock.calls.length >= 2),
    );
    const removeWorktreeFn = mock(() => Promise.resolve());
    const result = await triageTestFailures('/root/proj', '/workdir', ['a.test.ts'], {
      ...infra,
      createWorktreeFn,
      setupWorktreeFn,
      removeWorktreeFn,
    });
    expect(result).toEqual({ preExisting: [], newFailures: ['a.test.ts'] });
    expect(createWorktreeFn).toHaveBeenCalledTimes(1);
    expect(setupWorktreeFn).toHaveBeenCalledTimes(2);
    expect(setupWorktreeFn.mock.calls[0]?.[0]).toBe(setupWorktreeFn.mock.calls[1]?.[0]);
    expect(removeWorktreeFn).toHaveBeenCalledTimes(1);
  });

  test('setup failing twice returns null (indeterminate) and removes the worktree once', async () => {
    const setupWorktreeFn = mock(() => Promise.resolve(false));
    const removeWorktreeFn = mock(() => Promise.resolve());
    const result = await triageTestFailures('/root/proj', '/workdir', ['a.test.ts'], {
      ...infra,
      createWorktreeFn: () => Promise.resolve(true),
      setupWorktreeFn,
      removeWorktreeFn,
    });
    expect(result).toBeNull();
    expect(setupWorktreeFn).toHaveBeenCalledTimes(2);
    expect(removeWorktreeFn).toHaveBeenCalledTimes(1);
  });
});

// Task 2361: "pre-existing" needs the same test items to fail in BOTH baseline runs.
describe('triageTestFailures — the baseline is run twice (task 2361)', () => {
  const main = mkdtempSync(join(tmpdir(), 'rapitas-t2361-'));
  afterAll(() => rmSync(main, { recursive: true, force: true }));

  const PASS: MeasuredFileResult = { failed: false, passedCount: 1 };
  const TIMEOUT: MeasuredFileResult = { failed: false, unreadableReason: 'the run timed out' };
  /** A comparable failed run: named items, or a confirmed Bun load error. */
  const fail = (...names: string[]): MeasuredFileResult => ({
    failed: true,
    comparison: names.length ? { kind: 'item-names', names } : { kind: 'bun-load-error' },
  });

  /** Runs each file once "now" and then against the queued baseline results. */
  async function run(
    files: Record<string, { now: MeasuredFileResult; base: MeasuredFileResult[] | null }>,
  ) {
    let baselineRuns = 0;
    const queues = new Map(Object.entries(files).map(([f, v]) => [f, [...(v.base ?? [])]]));
    const result = await triageTestFailures('/w', '/w', Object.keys(files), {
      resolveBaseCommitFn: () => Promise.resolve('abc123'),
      getMainRepoRootFn: () => Promise.resolve(main),
      createWorktreeFn: (_root, dir) => {
        for (const [file, v] of Object.entries(files)) {
          mkdirSync(dirname(join(dir, file)), { recursive: true });
          if (v.base) writeFileSync(join(dir, file), '');
        }
        return Promise.resolve(true);
      },
      setupWorktreeFn: () => Promise.resolve(true),
      removeWorktreeFn: () => Promise.resolve(),
      measureFileFn: (file, root) => {
        if (root === '/w') return Promise.resolve(files[file]!.now);
        baselineRuns++;
        return Promise.resolve(queues.get(file)!.shift() ?? PASS);
      },
    });
    return { result, baselineRuns };
  }

  const one = (now: MeasuredFileResult, base: MeasuredFileResult[] | null) =>
    run({ 'a.test.ts': { now, base } });
  const PRE = { preExisting: ['a.test.ts'], newFailures: [] };
  const NEW = { preExisting: [], newFailures: ['a.test.ts'] };

  test.each([
    ['row 1: A / A / A is pre-existing', fail('A'), [fail('A'), fail('A')], PRE, 2],
    ['row 2: A / A / pass is indeterminate', fail('A'), [fail('A'), PASS], null, 2],
    ['row 3: A / pass is new', fail('A'), [PASS], NEW, 1],
    ['row 4: A / only B is new', fail('A'), [fail('B')], NEW, 1],
    ['row 5: unnamed thrice is pre-existing', fail(), [fail(), fail()], PRE, 2],
    ['row 6: unnamed / unnamed / pass is indeterminate', fail(), [fail(), PASS], null, 2],
    ['row 7: file missing in the baseline is new', fail('A'), null, NEW, 0],
  ] as const)('%s', async (_name, now, base, expected, runs) => {
    const got = await one(now, base === null ? null : [...base]);
    expect(got.result).toEqual(expected as never);
    expect(got.baselineRuns).toBe(runs);
  });

  const marked: MeasuredFileResult = {
    failed: true,
    comparison: { kind: 'item-names', names: ['A'] },
  };
  const unmarked: MeasuredFileResult = { failed: true };
  const emptyNames: MeasuredFileResult = {
    failed: true,
    comparison: { kind: 'item-names', names: [] },
  };

  // Task 2361: without an explicit mark on all three runs nothing is pre-existing.
  test.each<[string, string, MeasuredFileResult, MeasuredFileResult[]]>([
    ['no-mark', 'a.test.ts', unmarked, [unmarked, unmarked]],
    ['empty-names', 'a.test.ts', emptyNames, [emptyNames, emptyNames]],
    ['current-unmarked', 'a.test.ts', unmarked, [marked, marked]],
    ['first-unmarked', 'a.test.ts', marked, [unmarked, marked]],
    ['second-unmarked', 'a.test.ts', marked, [marked, unmarked]],
    ['non-bun-boolean-only', 'a.test.cjs', unmarked, [unmarked, unmarked]],
  ])('%s is indeterminate', async (_name, file, now, base) => {
    expect((await run({ [file]: { now, base: [...base] } })).result).toBeNull();
  });

  test('real-boolean-only is indeterminate', async () => {
    const result = await triageTestFailures('/w', '/w', ['a.test.ts'], {
      resolveBaseCommitFn: () => Promise.resolve('abc123'),
      getMainRepoRootFn: () => Promise.resolve(main),
      createWorktreeFn: (_root, dir) => {
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'a.test.ts'), '');
        return Promise.resolve(true);
      },
      setupWorktreeFn: () => Promise.resolve(true),
      removeWorktreeFn: () => Promise.resolve(),
      isTestFileFailingFn: () => Promise.resolve(true),
    });
    expect(result).toBeNull();
  });

  test('a current item missing from the baseline is a new failure', async () => {
    const got = await one(fail('A', 'B'), [fail('A'), fail('A')]);
    expect(got.result).toEqual(NEW);
  });

  test('item order does not matter', async () => {
    const got = await one(fail('A', 'B'), [fail('B', 'A'), fail('B', 'C', 'A')]);
    expect(got.result).toEqual(PRE);
  });

  test('a named failure never matches an unnamed one', async () => {
    expect((await one(fail('A'), [fail()])).result).toEqual(NEW);
    expect((await one(fail(), [fail('A')])).result).toEqual(NEW);
    expect((await one(fail('A'), [fail('A'), fail()])).result).toBeNull();
  });

  test('a timeout on the second baseline run is indeterminate', async () => {
    expect((await one(fail('A'), [fail('A'), TIMEOUT])).result).toBeNull();
  });

  test('keeps other classifications when one file is inconsistent', async () => {
    const got = await run({
      'a.test.ts': { now: fail('A'), base: [fail('A'), fail('A')] },
      'b.test.ts': { now: fail('B'), base: [fail('B'), PASS] },
      'c.test.ts': { now: fail('C'), base: [PASS] },
    });
    expect(got.result).toEqual({
      preExisting: ['a.test.ts'],
      newFailures: ['c.test.ts'],
      unattributed: ['b.test.ts'],
      unattributedReason: 'baseline-disagreed',
    });
  });

  /** One TAP entry: a failure of its own, a rollup of failed children, or a file-level exit. */
  type Entry = [name: string, kind: 'own' | 'rollup' | 'exit' | 'pass', children?: Entry[]];
  const DIAGNOSTIC = {
    own: "failureType: 'testCodeFailure'",
    rollup: "failureType: 'subtestsFailed'",
    exit: 'exitCode: 1',
  };
  const render = (entries: Entry[], pad = ''): string[] =>
    entries.flatMap(([name, kind, children = []]) => [
      `${pad}# Subtest: ${name}`,
      ...render(children, `${pad}    `),
      `${pad}${kind === 'pass' ? '' : 'not '}ok 1 - ${name}`,
      ...(kind === 'pass' ? [] : [`${pad}  ---`, `${pad}  ${DIAGNOSTIC[kind]}`, `${pad}  ...`]),
    ]);
  const tally = (entries: Entry[]): { tests: number; fail: number } =>
    entries.reduce(
      (sum, [, kind, children = []]) => {
        const inner = tally(children);
        return {
          tests: sum.tests + 1 + inner.tests,
          fail: sum.fail + (kind === 'pass' ? 0 : 1) + inner.fail,
        };
      },
      { tests: 0, fail: 0 },
    );
  /** A finished report: the entries plus node's own closing counts. */
  const report = (entries: Entry[]) => {
    const { tests, fail } = tally(entries);
    const summary = `# tests ${tests}\n# suites 0\n# pass ${tests - fail}\n# fail ${fail}\n`;
    const rest = '# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 1\n';
    return ['TAP version 13', ...render(entries), summary + rest].join('\n');
  };
  const names = (entries: Entry[]) => parseNodeTapFailures(report(entries), main, 'a.test.cjs');

  const leafB: Entry = ['B', 'own'];
  const rollupA: Entry = ['A', 'rollup', [leafB]];
  const ownA: Entry = ['A', 'own'];

  /** A failed run as the real TAP reader reports it. */
  const measured = (entries: Entry[]): MeasuredFileResult => {
    const read = names(entries);
    return read.ambiguous || read.names.length === 0
      ? { failed: true }
      : { failed: true, comparison: { kind: 'item-names', names: read.names } };
  };
  const plain = measured([ownA]);
  const twice = measured([ownA, ['A', 'pass']]);
  const self = measured([['a.test.cjs', 'own']]);

  test.each<[string, MeasuredFileResult, MeasuredFileResult[]]>([
    ['duplicate-current-and-baseline', twice, [twice, twice]],
    ['duplicate-first-baseline', plain, [twice, plain]],
    ['duplicate-second-baseline', plain, [plain, twice]],
    ['test-name-is-file-path', self, [self, self]],
  ])('%s is indeterminate', async (_name, now, base) => {
    expect((await one(now, [...base])).result).toBeNull();
  });

  test.each<[string, Entry[], Entry[]]>([
    ['an independent A beside A > B', [ownA, rollupA], [rollupA]],
    [
      'two parents named A, one failing itself',
      [['A', 'own', [['C', 'pass']]], rollupA],
      [rollupA],
    ],
    ['the same under a suite', [['S', 'rollup', [ownA, rollupA]]], [['S', 'rollup', [rollupA]]]],
    ['two independent A beside the parent A', [ownA, ownA, rollupA], [rollupA]],
    ['one of two independent A is new', [ownA, ownA, rollupA], [ownA, rollupA]],
  ])('TAP: %s is indeterminate', async (_name, now, before) => {
    const base = measured(before);
    expect((await one(measured(now), [base, base])).result).toBeNull();
    const same = measured(now);
    expect((await one(same, [same, same])).result).toBeNull();
  });

  test('TAP: a suite hook against a failed child is a new failure', async () => {
    const now = measured([['S', 'own']]);
    const base = measured([['S', 'rollup', [ownA]]]);
    expect((await one(now, [base, base])).result).toEqual(NEW);
    expect((await one(now, [now, now])).result).toEqual(PRE);
  });

  test.each<[string, string]>([
    ['the relative file name', 'a.test.cjs'],
    ['the absolute file path', join(main, 'a.test.cjs').replace(/\\/g, '\\\\')],
    ['a dot-slash file name', './a.test.cjs'],
  ])('TAP: a nested test named like %s is kept', (_name, title) => {
    const suite = (parent: string): Entry => [parent, 'rollup', [[title, 'own']]];
    expect(names([suite('x'), suite('y')])).toEqual({
      names: [JSON.stringify(['x', title]), JSON.stringify(['y', title])],
      ambiguous: true,
    });
  });

  test('TAP: only the file-level exit entry is dropped', () => {
    expect(names([['a.test.cjs', 'exit']])).toEqual({ names: [], ambiguous: false });
    expect(names([['a.test.cjs', 'own']])).toEqual({
      names: ['["a.test.cjs"]'],
      ambiguous: true,
    });
  });
});
