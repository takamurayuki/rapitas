/**
 * test-triage-measured.test
 *
 * Pins the boundary table of task 1864: a bulk test run that fails but whose files
 * all pass one by one must yield a consistent PASS record with a summed count, and a
 * count that cannot be read must make the check unverifiable (never a bare pass).
 */
import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { attachFailureHints } from './check-catalog/failure-hints';
import { measureTestFile, type MeasuredFileResult } from './test-triage-measured';
import { runMeasuredTest } from './verification-test-measurement';
import { triageTestFailures, type TriageRunnerOpts } from './test-triage';
import { buildTriagedTestCheck } from './test-triage-report';
import { testProject } from './verifier-project-typecheck-test';
import { mergeChecks } from './verifier-project-lint';

const infra: TriageRunnerOpts = {
  resolveBaseCommitFn: () => Promise.resolve('abc123'),
  getMainRepoRootFn: () => Promise.resolve('/main-repo'),
  createWorktreeFn: () => Promise.resolve(true),
  setupWorktreeFn: () => Promise.resolve(true),
  removeWorktreeFn: () => Promise.resolve(),
  retryDelayMs: 0,
};

/** Twelve files, as in task 1854 (one bulk command, twelve single reruns). */
const FILES = Array.from({ length: 12 }, (_, i) => `t${i}.test.ts`);

const measureFrom =
  (table: Record<string, MeasuredFileResult>) =>
  async (file: string): Promise<MeasuredFileResult> =>
    table[file] ?? { failed: false, passedCount: 1 };

const check = (triage: Awaited<ReturnType<typeof triageTestFailures>>, raw = ['bulk boom']) =>
  buildTriagedTestCheck({
    triage,
    scopedFiles: FILES,
    rawFailures: raw,
    commandCount: 1,
    maxDetailChars: 2000,
    bulkExitCode: 3,
  });

describe('triage: bulk failed but all singles pass records summed count', () => {
  test('triage: bulk failed but all singles pass records summed count', async () => {
    const triage = await triageTestFailures('/p', '/w', FILES, {
      ...infra,
      measureFileFn: measureFrom(
        Object.fromEntries(FILES.map((f, i) => [f, { failed: false, passedCount: i + 1 }])),
      ),
    });
    expect(triage?.passedCount).toBe(78);
    const c = check(triage);
    expect(c).toMatchObject({ ok: true, errorCount: 0, passedCount: 78 });
    expect(c.bulkRun).toMatchObject({ unstable: true, exitCode: 3 });
    // the pass record carries no exit code of its own and no failure guidance
    expect(c.exitCode).toBeUndefined();
    const [hinted] = attachFailureHints([c], FILES);
    expect(hinted?.gateMessage).toBeUndefined();
    expect(hinted?.fixHint).toBeUndefined();
  });

  test('triage: summed count is order independent', async () => {
    // distinct per-file counts, so a result that depended on order or dropped a file would differ
    const table = Object.fromEntries(
      FILES.map((f, i) => [f, { failed: false, passedCount: 2 ** i }]),
    );
    const a = await triageTestFailures('/p', '/w', FILES, {
      ...infra,
      measureFileFn: measureFrom(table),
    });
    const b = await triageTestFailures('/p', '/w', [...FILES].reverse(), {
      ...infra,
      measureFileFn: measureFrom(table),
    });
    expect(a?.passedCount).toBe(4095);
    expect(b?.passedCount).toBe(4095);
  });

  test('1854 shape through testProject: bulk exit 3, twelve singles exit 0, count is summed', async () => {
    const root = mkdtempSync(join(tmpdir(), 'rapitas-t1864-'));
    try {
      writeFileSync(join(root, 'package.json'), '{"scripts":{"test":"bun test"}}');
      mkdirSync(join(root, 'src'), { recursive: true });
      const rel = FILES.map((f) => `src/${f}`);
      rel.forEach((f) =>
        writeFileSync(join(root, f), 'import {test} from "bun:test"; test("x",()=>{});\n'),
      );
      const out = await testProject(root, root, rel, {
        run: () => Promise.resolve({ code: 3, stdout: '', stderr: 'timed out under load' }),
        triageOpts: { ...infra, measureFileFn: measureFrom({}) },
      });
      expect(out).toMatchObject({ name: 'test', ran: true, ok: true, passedCount: 12 });
      expect(out?.exitCode).toBeUndefined();
      expect(out?.failedCount).toBeUndefined();
      expect(out?.bulkRun?.exitCode).toBe(3);
      expect(out?.bulkRun?.outputTail).toContain('timed out under load');
      // reaching the real job record: mergeChecks keeps it and hints stay off
      const merged = mergeChecks('test', [out!]);
      expect(merged.bulkRun?.unstable).toBe(true);
      expect(merged.exitCode).toBeUndefined();
      expect(attachFailureHints([merged], rel)[0]?.gateMessage).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('triage: other boundary rows', () => {
  test('triage: bulk passed keeps a plain passing record', () => {
    const c = buildTriagedTestCheck({
      triage: { preExisting: [], newFailures: [], passedCount: 5 },
      scopedFiles: FILES,
      rawFailures: [],
      commandCount: 1,
      maxDetailChars: 2000,
    });
    expect(c.ok).toBe(true);
    expect(c.passedCount).toBe(5);
  });

  test('triage: pre-existing failure is excluded as before', async () => {
    const bad = FILES[0]!;
    const main = mkdtempSync(join(tmpdir(), 'rapitas-t1864-main-'));
    const triage = await triageTestFailures('/w', '/w', FILES, {
      ...infra,
      getMainRepoRootFn: () => Promise.resolve(main),
      // the baseline has the file too (a real directory), so its failure there is pre-existing
      createWorktreeFn: (_root, baseDir) => {
        mkdirSync(baseDir, { recursive: true });
        writeFileSync(join(baseDir, bad), '');
        return Promise.resolve(true);
      },
      measureFileFn: async (f) =>
        f === bad
          ? { failed: true, comparison: { kind: 'item-names', names: ['A'] } }
          : { failed: false, passedCount: 2 },
    });
    rmSync(main, { recursive: true, force: true });
    expect(triage?.preExisting).toEqual([bad]);
    const c = check(triage);
    // the file only fails because of itself in the baseline too → excluded, count of the passers only
    expect(c).toMatchObject({ ok: true, passedCount: 22, preExistingFailures: [bad] });
    // the bulk output tail is kept here too, but this is not an unstable (all-pass) record
    expect(c.bulkRun).toMatchObject({ unstable: false });
  });

  test('triage: new failure stays failed with hints', async () => {
    const bad = FILES[1]!;
    const triage = await triageTestFailures('/p', '/w', FILES, {
      ...infra,
      // fails here, and does not exist in the baseline → new failure
      measureFileFn: async (f) =>
        f === bad ? { failed: true, unreadableReason: 'x' } : { failed: false, passedCount: 1 },
    });
    const c = check(triage);
    expect(c).toMatchObject({ ok: false, errorCount: 1 });
    expect(attachFailureHints([c], FILES)[0]?.gateMessage).toBeTruthy();
  });

  test('triage: unreadable count marks check unverifiable', async () => {
    const triage = await triageTestFailures('/p', '/w', FILES, {
      ...infra,
      measureFileFn: measureFrom({
        [FILES[3]!]: { failed: false, unreadableReason: 'no report was written' },
      }),
    });
    const c = check(triage);
    expect(c).toMatchObject({ ok: false, ran: false, unverifiable: true, errorCount: 0 });
    expect(c.passedCount).toBeUndefined();
    expect(c.details).toContain('no report was written');
    // the merged job is unverifiable too, which self-repair does not hand to the implementer
    expect(mergeChecks('test', [c]).unverifiable).toBe(true);
  });

  test('triage: empty scope returns empty classification', async () => {
    expect(await triageTestFailures('/p', '/w', [])).toEqual({ preExisting: [], newFailures: [] });
  });
});

describe('triage: timeout makes the count unverifiable', () => {
  test('triage: timeout makes the count unverifiable', async () => {
    const res = await measureTestFile('a.test.ts', '/nonexistent-root', () =>
      Promise.resolve({ code: 124, stdout: '', stderr: '' }),
    );
    expect(res.failed).toBe(false); // a timeout is not a failure
    expect(res.passedCount).toBeUndefined();
    expect(res.unreadableReason).toBeTruthy();
  });

  test('a real failure exit is a failure', async () => {
    const res = await measureTestFile('a.test.ts', '/nonexistent-root', () =>
      Promise.resolve({ code: 1, stdout: '', stderr: '' }),
    );
    expect(res.failed).toBe(true);
  });
});

describe('comparison mark (task 2361)', () => {
  const failedA = '<testcase name="A" classname="s"><failure /></testcase>';
  const xml = `<testsuites tests="1" failures="1">${failedA}</testsuites>`;
  const tally = '\n 0 pass\n 1 fail\n 1 error\nRan 1 test across 1 file. [1.00ms]\n';

  /** One measured run whose report (when given) is written where the reporter would. */
  const markOf = async (command: string, code: number, report?: string, stderr = '') => {
    const out = await runMeasuredTest(command, '/nonexistent-root', 1000, (c) => {
      const path = c.match(
        /(?:outfile=|outputFile\.json=|destination=)"([^"]+\.(?:xml|json|tap))"/,
      );
      if (report !== undefined) writeFileSync(path![1]!, report);
      return Promise.resolve({ code, stdout: '', stderr });
    });
    return out.comparison;
  };

  test('measureTestFile marks only comparable failed runs', async () => {
    const bun = 'bun test "a.test.ts"';
    expect(await markOf(bun, 1, xml)).toEqual({ kind: 'item-names', names: ['["s","A"]'] });
    expect(await markOf(bun, 1, undefined, tally)).toEqual({ kind: 'bun-load-error' });
    const unmarked: Array<Parameters<typeof markOf>> = [
      [bun, 0, xml],
      [bun, 0, undefined, tally],
      [bun, 124, xml],
      [bun, 1],
      [bun, 1, ''],
      [bun, 1, '', tally],
      [bun, 1, xml.slice(0, -5), tally],
      [bun, 1, '<testsuites tests="0" failures="0"></testsuites>'],
      ['vitest run "a.test.ts"', 1, undefined, tally],
      ['node --test "a.test.cjs"', 1, undefined, tally],
      ['npm test', 1, undefined, tally],
    ];
    for (const args of unmarked) expect(await markOf(...args)).toBeUndefined();
  });
});

describe('bulkRun evidence survives every outcome of a failed bulk run', () => {
  const raw = `${'z'.repeat(3000)}ROOTCAUSE`;
  const build = (triage: Parameters<typeof buildTriagedTestCheck>[0]['triage']) =>
    buildTriagedTestCheck({
      triage,
      scopedFiles: ['a.test.ts'],
      rawFailures: [raw],
      commandCount: 1,
      maxDetailChars: 2000,
      bulkExitCode: 3,
    });
  const cases = [
    ['unreadable count', { preExisting: [], newFailures: [], unreadableReason: 'no report' }, true],
    ['new failure', { preExisting: [], newFailures: ['a.test.ts'], passedCount: 1 }, false],
    ['pre-existing only', { preExisting: ['a.test.ts'], newFailures: [], passedCount: 1 }, false],
    ['indeterminate triage', null, false],
  ] as const;

  test.each(cases)('%s keeps the tail in bulkRun', (_name, triage, unstable) => {
    const c = build(triage);
    expect(c.bulkRun?.outputTail.endsWith('ROOTCAUSE')).toBe(true);
    expect(c.bulkRun?.exitCode).toBe(3);
    expect(c.details).not.toContain('ROOTCAUSE'); // the head-cut details lose it
    // only an all-pass triage without an unreadable reason is flagged unstable... unreadable files all passed too
    expect(c.bulkRun?.unstable).toBe(unstable);
  });

  test('no bulk failure output leaves no bulkRun', () => {
    const c = buildTriagedTestCheck({
      triage: { preExisting: [], newFailures: [], passedCount: 1 },
      scopedFiles: ['a.test.ts'],
      rawFailures: [],
      commandCount: 1,
      maxDetailChars: 2000,
    });
    expect(c.bulkRun).toBeUndefined();
  });
});

describe('bulkRun evidence', () => {
  const tail = (n: number) => `${'h'.repeat(Math.max(0, n - 7))}ENDMARK`.slice(-n);
  const passing = { preExisting: [], newFailures: [], passedCount: 12 };
  const run = (raw: string) =>
    buildTriagedTestCheck({
      triage: passing,
      scopedFiles: ['a/b.test.ts', 'c.test.ts'],
      rawFailures: [raw],
      commandCount: 1,
      maxDetailChars: 2000,
    });

  test('bulkRun: outputTail keeps the last 1000 chars', () => {
    const exact = tail(1000);
    expect(run(exact).bulkRun?.outputTail).toBe(exact);
    const over = `START${tail(1200)}`;
    const got = run(over).bulkRun?.outputTail ?? '';
    expect(got).toHaveLength(1000);
    expect(got.endsWith('ENDMARK')).toBe(true);
    expect(got).not.toContain('START');
  });

  test('bulkRun: outputTail survives details truncation', () => {
    const c = run(`${'x'.repeat(5000)}FINALLINE`);
    expect(c.details.length).toBeLessThanOrEqual(2000);
    expect(c.details).not.toContain('FINALLINE');
    expect(c.bulkRun?.outputTail.endsWith('FINALLINE')).toBe(true);
  });

  test('bulkRun: failed files use forward slashes', () => {
    const c = run('FAIL a\\b.test.ts > boom');
    expect(c.bulkRun?.failedFiles).toEqual(['a/b.test.ts']);
  });
});
