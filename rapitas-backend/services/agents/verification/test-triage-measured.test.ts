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
import { triageTestFailures, type TriageRunnerOpts } from './test-triage';
import { readFailedNames } from './test-report-parsers';
import { parseNodeTapFailures } from './node-test-runner';
import { buildTriagedTestCheck } from './test-triage-report';
import { testProject } from './verifier-project-typecheck-test';
import { triagedTestCheck } from './verifier-project-test-triaged';
import { runMeasuredTest } from './verification-test-measurement';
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
        f === bad ? { failed: true, unreadableReason: 'x' } : { failed: false, passedCount: 2 },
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

// Task 2361: failed item names are read from the same reports as the counts.
describe('failed item names (task 2361)', () => {
  const root = () => mkdtempSync(join(tmpdir(), 'rapitas-t2361-names-'));
  const bunXml = (cases: string) => `<testsuites>${cases}</testsuites>`;
  const failed = (classname: string, name: string) =>
    `<testcase name="${name}" classname="${classname}" line="1"><failure /></testcase>`;

  test('readFailedNames returns nothing for unreadable reports', () => {
    expect(readFailedNames('bun', '')).toEqual([]);
    expect(readFailedNames('bun', bunXml('<testcase name="ok" classname="s" />'))).toEqual([]);
    expect(readFailedNames('vitest', '{broken')).toEqual([]);
    expect(readFailedNames('vitest', 'null')).toEqual([]);
    expect(readFailedNames('vitest', '{"testResults":[null,{}]}')).toEqual([]);
    // a failed item without a title still counts, so it cannot vanish from the comparison
    const untitled = '{"testResults":[{"assertionResults":[{"status":"failed"}]}]}';
    expect(readFailedNames('vitest', untitled)).toEqual(['[""]']);
  });

  test('same title under different suites is distinct', () => {
    const names = readFailedNames(
      'bun',
      bunXml(`${failed('outer', '全角「項目」')}${failed('other', '全角「項目」')}`),
    );
    expect(names).toHaveLength(2);
    expect(new Set(names).size).toBe(2);
    // a failure element that only appears inside captured output is not a failure
    const output = '<testcase name="ok" classname="s"><![CDATA[<failure />]]></testcase>';
    expect(readFailedNames('bun', bunXml(output))).toEqual([]);
  });

  test('TAP failures ignore the file self entry and CRLF', () => {
    const cwd = root();
    const self = join(cwd, 'a.test.cjs').replace(/\\/g, '\\\\');
    const tap = [
      'TAP version 13',
      '# Subtest: suite',
      '    # Subtest: inner',
      '    not ok 1 - inner',
      '      ---',
      '      not ok 9 - inside diagnostics',
      '      ...',
      '    # Subtest: later',
      '    not ok 2 - later # TODO',
      '    1..2',
      'not ok 1 - suite',
      '  ---',
      "  failureType: 'subtestsFailed'",
      '  ...',
      `not ok 2 - ${self}`,
      '  ---',
      '  exitCode: 1',
      '  ...',
    ].join('\r\n');
    expect(parseNodeTapFailures(tap, cwd, 'a.test.cjs')).toEqual(['["suite","inner"]']);
    rmSync(cwd, { recursive: true, force: true });
  });

  test('measureTestFile carries failed names from vitest and node reports', async () => {
    const dir = root();
    const measured = (command: string, pattern: RegExp, body: string) =>
      runMeasuredTest(command, dir, 1000, (c) => {
        writeFileSync(c.match(pattern)![1]!, body);
        return Promise.resolve({ code: 1, stdout: '', stderr: '' });
      });
    try {
      const json = JSON.stringify({
        testResults: [
          { assertionResults: [{ status: 'failed', ancestorTitles: ['s'], title: 'x' }] },
        ],
      });
      const vitest = await measured('vitest run "a.test.ts"', /outputFile\.json="([^"]+)"/, json);
      expect(vitest.failedNames).toEqual(['["s","x"]']);
      const node = await measured(
        'node --test "a.test.cjs"',
        /destination="([^"]+report\.tap)"/,
        'TAP version 13\nnot ok 1 - y\n',
      );
      expect(node.failedNames).toEqual(['["y"]']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('failed names are read from a real node --test run', async () => {
    const dir = root();
    try {
      writeFileSync(
        join(dir, 'a.test.cjs'),
        "const { describe, test } = require('node:test');\ndescribe('s', () => { test('x #1', () => { throw new Error('boom'); }); test('a.test.cjs', () => { throw new Error('same name'); }); });\n",
      );
      const result = await measureTestFile('a.test.cjs', dir);
      // node escapes `#` in TAP; the key only has to be stable between the two versions
      expect(result.failedNames).toEqual([
        JSON.stringify(['s', 'x \\#1']),
        JSON.stringify(['s', 'a.test.cjs']),
      ]);
      // a load error is the file's own entry, which is not a test item
      writeFileSync(join(dir, 'a.test.cjs'), "require('node:test'); require('./no-such');\n");
      const broken = await measureTestFile('a.test.cjs', dir);
      expect(broken.failed).toBe(true);
      expect(broken.failedNames).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  /** Real `bun test` for both versions; only the baseline worktree is stubbed. */
  async function realTriage(current: string, baseline: string) {
    const main = root();
    const work = root();
    try {
      writeFileSync(join(work, 'package.json'), '{"scripts":{"test":"bun test"}}');
      writeFileSync(join(work, 'a.test.ts'), current);
      return await triageTestFailures(work, work, ['a.test.ts'], {
        ...infra,
        getMainRepoRootFn: () => Promise.resolve(main),
        createWorktreeFn: (_root, dir) => {
          mkdirSync(dir, { recursive: true });
          writeFileSync(join(dir, 'package.json'), '{"scripts":{"test":"bun test"}}');
          writeFileSync(join(dir, 'a.test.ts'), baseline);
          return Promise.resolve(true);
        },
      });
    } finally {
      rmSync(main, { recursive: true, force: true });
      rmSync(work, { recursive: true, force: true });
    }
  }

  const failing = (title: string) =>
    `import {test, expect} from "bun:test"; test("${title}", () => expect(1).toBe(2));\n`;

  test('a load error failing twice is pre-existing with the real runner', async () => {
    const broken = 'import "./no-such-module";\n';
    const triage = await realTriage(broken, broken);
    expect(triage?.preExisting).toEqual(['a.test.ts']);
  }, 60_000);

  test('a different baseline item is a new failure with the real runner', async () => {
    expect((await realTriage(failing('A'), failing('B')))?.newFailures).toEqual(['a.test.ts']);
    expect((await realTriage(failing('A'), failing('A')))?.preExisting).toEqual(['a.test.ts']);
    // the same title under another suite is another item
    const inSuite = (suite: string) =>
      `import {describe, test, expect} from "bun:test"; describe("${suite}", () => test("A", () => expect(1).toBe(2)));\n`;
    const moved = await realTriage(inSuite('x'), inSuite('y'));
    expect(moved?.newFailures).toEqual(['a.test.ts']);
  }, 60_000);

  test('testProject reports no pre-existing failure when the second baseline run passes', async () => {
    const project = root();
    const main = root();
    try {
      writeFileSync(join(project, 'package.json'), '{"scripts":{"test":"bun test"}}');
      writeFileSync(join(project, 'a.test.ts'), failing('A'));
      let baselineRuns = 0;
      const input = {
        projectRoot: project,
        workdir: project,
        relFiles: ['a.test.ts'],
        commands: ['bun test --isolate "a.test.ts"'],
        failures: ['1 fail'],
        triageOpts: {
          ...infra,
          getMainRepoRootFn: () => Promise.resolve(main),
          createWorktreeFn: (_root: string, dir: string) => {
            mkdirSync(dir, { recursive: true });
            writeFileSync(join(dir, 'a.test.ts'), '');
            return Promise.resolve(true);
          },
          measureFileFn: (_file: string, at: string) =>
            Promise.resolve({
              failed: at === project || ++baselineRuns === 1,
              failedNames: ['A'],
            }),
        },
      };
      const out = await triagedTestCheck(input, (check) => check);
      expect(out?.preExistingFailures).toBeUndefined();
      expect(out?.indeterminateFailures).toEqual(['a.test.ts']);
      expect(baselineRuns).toBe(2);
    } finally {
      rmSync(project, { recursive: true, force: true });
      rmSync(main, { recursive: true, force: true });
    }
  });
});
