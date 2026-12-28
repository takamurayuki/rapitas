/**
 * test-triage-names.test
 *
 * Failed item names of task 2361: reading them from each runner's report, and when
 * they cannot be compared. Split out of test-triage-measured.test.ts (file-size limit).
 */
import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { measureTestFile, type MeasuredFileResult } from './test-triage-measured';
import { triageTestFailures, type TriageRunnerOpts } from './test-triage';
import { readFailedNames } from './test-report-parsers';
import { parseNodeTapFailures } from './node-test-runner';
import { triagedTestCheck } from './verifier-project-test-triaged';
import { runMeasuredTest } from './verification-test-measurement';

const infra: TriageRunnerOpts = {
  resolveBaseCommitFn: () => Promise.resolve('abc123'),
  getMainRepoRootFn: () => Promise.resolve('/main-repo'),
  createWorktreeFn: () => Promise.resolve(true),
  setupWorktreeFn: () => Promise.resolve(true),
  removeWorktreeFn: () => Promise.resolve(),
  retryDelayMs: 0,
};

// Task 2361: failed item names are read from the same reports as the counts.
describe('failed item names (task 2361)', () => {
  const root = () => mkdtempSync(join(tmpdir(), 'rapitas-t2361-names-'));
  const bunXml = (...cases: string[]) => {
    const failures = cases.filter((c) => c.includes('<failure />') && !c.includes('CDATA')).length;
    return `<testsuites tests="${cases.length}" failures="${failures}">${cases.join('')}</testsuites>`;
  };
  const vitestJson = (assertionResults: Array<{ status: string; [key: string]: unknown }>) =>
    JSON.stringify({
      numTotalTests: assertionResults.length,
      numFailedTests: assertionResults.filter((a) => a.status === 'failed').length,
      testResults: [{ assertionResults }],
    });
  const tap = (body: string, tests: number, fail: number) =>
    `TAP version 13\n${body}# tests ${tests}\n# suites 0\n# pass ${tests - fail}\n# fail ${fail}\n` +
    '# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 1\n';
  const testcase = (classname: string, name: string, body = '<failure />') =>
    `<testcase name="${name}" classname="${classname}" line="1">${body}</testcase>`;
  const bun = (...cases: string[]) => readFailedNames('bun', bunXml(...cases), '/p', 'a.test.ts');
  const vitest = (raw: string) => readFailedNames('vitest', raw, '/p', 'a.test.ts');
  const NONE = { names: [], ambiguous: false };
  const UNREADABLE = { names: [], ambiguous: true };

  test('readFailedNames names nothing from a report it cannot confirm as complete', () => {
    const [A, B] = [testcase('s', 'A'), testcase('s', 'B')];
    const whole = bunXml(A, B);
    const broken = [
      '',
      whole.slice(0, whole.indexOf(B)),
      whole.replace('</testcase></testsuites>', '</testsuites>'),
      whole.replace('failures="2"', 'failures="1"'),
      whole.replace('tests="2"', 'tests="3"'),
      `<testsuites>${A}</testsuites>`,
    ];
    for (const raw of broken) {
      expect(readFailedNames('bun', raw, '/p', 'a.test.ts')).toEqual(UNREADABLE);
    }
    const json = vitestJson([{ status: 'failed', title: 'A' }]);
    for (const raw of [
      '{broken',
      'null',
      '{"testResults":[null,{}]}',
      json.replace('"numTotalTests":1', '"numTotalTests":2'),
      json.replace('"numFailedTests":1', '"numFailedTests":2'),
      json.slice(0, -5),
    ]) {
      expect(vitest(raw)).toEqual(UNREADABLE);
    }
    const node = tap('not ok 1 - A\n', 1, 1);
    for (const raw of [
      node.slice(0, node.indexOf('# tests')),
      node.replace('# tests 1', '# tests 2'),
      node.replace('# fail 1', '# fail 2'),
    ]) {
      expect(parseNodeTapFailures(raw, '/p', 'a.test.cjs')).toEqual(UNREADABLE);
    }
    expect(bun(testcase('s', 'ok', ''))).toEqual(NONE);
    // a failed item without a title still counts, so it cannot vanish from the comparison
    expect(vitest(vitestJson([{ status: 'failed' }])).names).toEqual(['[""]']);
  });

  test('a failed path shared with any other item is not comparable', () => {
    const failed = testcase('s', 'A');
    expect(bun(failed, failed).ambiguous).toBe(true);
    for (const other of ['', '<skipped />', '<skipped message="TODO" />']) {
      expect(bun(failed, testcase('s', 'A', other)).ambiguous).toBe(true);
    }
    // a repeated path that did not fail leaves the failed ones comparable
    const passed = testcase('s', 'B', '');
    expect(bun(failed, passed, passed).ambiguous).toBe(false);
    const json = (status: string) =>
      vitestJson([
        { status: 'failed', ancestorTitles: ['s'], title: 'A' },
        { status, ancestorTitles: ['s'], title: 'A' },
      ]);
    expect(vitest(json('passed')).ambiguous).toBe(true);
    for (const directive of ['', ' # SKIP', ' # TODO']) {
      const read = parseNodeTapFailures(
        tap(`not ok 1 - A\nok 2 - A${directive}\n`, 2, 1),
        '/p',
        'a.test.cjs',
      );
      expect(read.names).toEqual(['["A"]']);
      expect(read.ambiguous).toBe(true);
    }
  });

  test('same title under different suites is distinct', () => {
    const read = bun(testcase('outer', '全角「項目」'), testcase('other', '全角「項目」'));
    expect(new Set(read.names).size).toBe(2);
    expect(read.ambiguous).toBe(false);
    // a failure element that only appears inside captured output is not a failure
    expect(bun(testcase('s', 'ok', '<![CDATA[<failure />]]>'))).toEqual(NONE);
  });

  test('an item named as the test file is not comparable', () => {
    const absolute = join(process.cwd(), 'a.test.ts');
    for (const title of ['a.test.ts', './a.test.ts']) {
      expect(bun(testcase('s', title)).ambiguous).toBe(true);
      // a parent of that name, escaped twice as Bun writes it, also counts
      expect(bun(testcase(`inner &amp;gt; ${title}`, 'x')).ambiguous).toBe(true);
    }
    const read = readFailedNames('bun', bunXml(testcase('', absolute)), process.cwd(), 'a.test.ts');
    expect(read.ambiguous).toBe(true);
    const titled = { status: 'passed', ancestorTitles: ['a.test.ts'], title: 'x' };
    expect(vitest(vitestJson([titled])).ambiguous).toBe(true);
  });

  test('TAP failures ignore the file self entry and CRLF', () => {
    const cwd = root();
    const self = join(cwd, 'a.test.cjs').replace(/\\/g, '\\\\');
    const report = [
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
      '# tests 4',
      '# suites 0',
      '# pass 0',
      '# fail 3',
      '# cancelled 0',
      '# skipped 0',
      '# todo 1',
      '# duration_ms 1',
    ].join('\r\n');
    expect(parseNodeTapFailures(report, cwd, 'a.test.cjs')).toEqual({
      names: ['["suite","inner"]'],
      ambiguous: false,
    });
    rmSync(cwd, { recursive: true, force: true });
  });

  test('measureTestFile carries failed names from vitest and node reports', async () => {
    const dir = root();
    const measured = (command: string, pattern: RegExp, body: string) =>
      runMeasuredTest(command, dir, 1000, (c) => {
        writeFileSync(c.match(pattern)![1]!, body);
        return Promise.resolve({ code: 1, stdout: '', stderr: '' });
      });
    const vitestRun = (...statuses: string[]) =>
      measured(
        'vitest run "a.test.ts"',
        /outputFile\.json="([^"]+)"/,
        vitestJson(statuses.map((status) => ({ status, ancestorTitles: ['s'], title: 'x' }))),
      );
    try {
      const single = await vitestRun('failed');
      expect(single.comparison).toEqual({ kind: 'item-names', names: ['["s","x"]'] });
      expect((await vitestRun('failed', 'passed')).comparison).toBeUndefined();
      const node = await measured(
        'node --test "a.test.cjs"',
        /destination="([^"]+report\.tap)"/,
        tap('not ok 1 - y\n', 1, 1),
      );
      expect(node.comparison).toEqual({ kind: 'item-names', names: ['["y"]'] });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('failed names are read from a real node --test run', async () => {
    const dir = root();
    try {
      const source = (second: string) =>
        `const { describe, test } = require('node:test');\ndescribe('s', () => { test('x #1', () => { throw new Error('boom'); }); test('${second}', () => { throw new Error('two'); }); });\n`;
      writeFileSync(join(dir, 'a.test.cjs'), source('y'));
      const result = await measureTestFile('a.test.cjs', dir);
      // node escapes `#` in TAP; the key only has to be stable between the two versions
      expect(result.comparison).toEqual({
        kind: 'item-names',
        names: [JSON.stringify(['s', 'x \\#1']), JSON.stringify(['s', 'y'])],
      });
      // an item named as the file leaves the whole run unmarked
      writeFileSync(join(dir, 'a.test.cjs'), source('a.test.cjs'));
      expect((await measureTestFile('a.test.cjs', dir)).comparison).toBeUndefined();
      // a load error is the file's own entry, which is not a test item
      writeFileSync(join(dir, 'a.test.cjs'), "require('node:test'); require('./no-such');\n");
      const broken = await measureTestFile('a.test.cjs', dir);
      expect(broken.failed).toBe(true);
      expect(broken.comparison).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  /** A real runner for both versions; only the baseline worktree is stubbed. */
  async function realTriage(current: string, baseline: string, file = 'a.test.ts') {
    const main = root();
    const work = root();
    try {
      writeFileSync(join(work, 'package.json'), '{"scripts":{"test":"bun test"}}');
      writeFileSync(join(work, file), current);
      return await triageTestFailures(work, work, [file], {
        ...infra,
        getMainRepoRootFn: () => Promise.resolve(main),
        createWorktreeFn: (_root, dir) => {
          mkdirSync(dir, { recursive: true });
          writeFileSync(join(dir, 'package.json'), '{"scripts":{"test":"bun test"}}');
          writeFileSync(join(dir, file), baseline);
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
  }, 60_000);

  test('nested suites keep the full path with the real runner', async () => {
    const nested = (outer: string) =>
      `import {describe, test, expect} from "bun:test"; describe("${outer}", () => describe("inner", () => test("A", () => expect(1).toBe(2))));\n`;
    expect((await realTriage(nested('x'), nested('y')))?.newFailures).toEqual(['a.test.ts']);
    expect((await realTriage(nested('x'), nested('x')))?.preExisting).toEqual(['a.test.ts']);
  }, 60_000);

  test('duplicate titles are indeterminate with the real runner', async () => {
    const twice = `${failing('A')}test("A", () => {});\n`;
    expect(await realTriage(twice, twice)).toBeNull();
  }, 60_000);

  test('duplicate titles are indeterminate with real node --test', async () => {
    const twice =
      "const { test } = require('node:test'); test('A', () => { throw new Error('x'); }); test('A', () => {});\n";
    expect(await realTriage(twice, twice, 'a.test.cjs')).toBeNull();
  }, 60_000);

  test('an ambiguous current run is still new when the baseline passes', async () => {
    const main = root();
    try {
      const triage = await triageTestFailures('/w', '/w', ['a.test.ts'], {
        ...infra,
        getMainRepoRootFn: () => Promise.resolve(main),
        createWorktreeFn: (_root, dir) => {
          mkdirSync(dir, { recursive: true });
          writeFileSync(join(dir, 'a.test.ts'), '');
          return Promise.resolve(true);
        },
        measureFileFn: (_file, at): Promise<MeasuredFileResult> =>
          Promise.resolve(at === '/w' ? { failed: true } : { failed: false, passedCount: 1 }),
      });
      expect(triage?.newFailures).toEqual(['a.test.ts']);
    } finally {
      rmSync(main, { recursive: true, force: true });
    }
  });

  /** `triagedTestCheck` over the real readers; each run is one Bun report, by call order. */
  async function checkWith(
    ...reports: Array<string | { stderr: string; xml?: string; code?: number }>
  ) {
    const project = root();
    const main = root();
    try {
      writeFileSync(join(project, 'package.json'), '{"scripts":{"test":"bun test"}}');
      writeFileSync(join(project, 'a.test.ts'), failing('A'));
      let calls = 0;
      const run = (command: string) => {
        const next = reports[calls++]!;
        const report = typeof next === 'string' ? { xml: next, stderr: '' } : next;
        if (report.xml !== undefined) {
          writeFileSync(command.match(/reporter-outfile="([^"]+)"/)![1]!, report.xml);
        }
        return Promise.resolve({ code: report.code ?? 1, stdout: '', stderr: report.stderr });
      };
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
          measureFileFn: (file: string, at: string) => measureTestFile(file, at, run),
        },
      };
      return await triagedTestCheck(input, (check) => check);
    } finally {
      rmSync(project, { recursive: true, force: true });
      rmSync(main, { recursive: true, force: true });
    }
  }

  const failedCase = (name: string) =>
    `<testcase name="${name}" classname="s"><failure /></testcase>`;
  const full = `<testsuites tests="2" failures="2">${failedCase('A')}${failedCase('B')}</testsuites>`;
  const onlyA = `<testsuites tests="1" failures="1">${failedCase('A')}</testsuites>`;
  const cut = full.slice(0, full.indexOf(failedCase('B')));

  test.each<[string, string[]]>([
    ['current cut off after item A', [cut, onlyA, onlyA]],
    [
      'current missing item B closing tag',
      [full.replace('</testcase></testsuites>', '</testsuites>'), onlyA, onlyA],
    ],
    ['current failure count off', [onlyA.replace('failures="1"', 'failures="2"'), onlyA, onlyA]],
    ['current test count off', [onlyA.replace('tests="1"', 'tests="2"'), onlyA, onlyA]],
    ['first baseline cut off', [onlyA, cut, onlyA]],
    ['second baseline cut off', [onlyA, onlyA, cut]],
  ])('an incomplete report is never pre-existing: %s', async (_name, reports) => {
    const out = await checkWith(...reports);
    expect(out?.preExistingFailures).toBeUndefined();
  });

  const tally = (end: string) => ({ stderr: `\n# Unhandled error between tests\n\n${end}` });
  const loadError = tally('\n 0 pass\n 1 fail\n 1 error\nRan 1 test across 1 file. [75.00ms]\n');

  test('without a report only a finished load-error tally is comparable', async () => {
    const known = await checkWith(loadError, loadError, loadError);
    expect(known?.preExistingFailures).toEqual(['a.test.ts']);
    for (const other of [
      tally(''),
      tally(' 0 pass\n 1 fail\n 1 error\n'),
      tally(' 1 pass\n 1 fail\n 1 error\nRan 2 tests across 1 file. [1.00ms]\n'),
      tally(' 0 pass\n 1 fail\nRan 1 test across 1 file. [1.00ms]\n'),
    ]) {
      for (const reports of [
        [other, loadError, loadError],
        [loadError, other, loadError],
        [loadError, loadError, other],
      ]) {
        expect((await checkWith(...reports))?.preExistingFailures).toBeUndefined();
      }
    }
  }, 60_000);

  // Constraint 9: an unnamed failure is pre-existing only as a confirmed Bun load error.
  test('an unnamed node failure is never pre-existing', async () => {
    const broken = "require('node:test'); require('./no-such');\n";
    expect(await realTriage(broken, broken, 'a.test.cjs')).toBeNull();
    const named =
      "const { test } = require('node:test'); test('A', () => { throw new Error('x'); });\n";
    // the current run carries no mark, so it is not compared at all
    expect(await realTriage(broken, named, 'a.test.cjs')).toBeNull();
  }, 60_000);

  test('an unnamed failure read from a report is never pre-existing', async () => {
    const empty = '<testsuites tests="0" failures="0"></testsuites>';
    const bunOut = await checkWith(empty, empty, empty);
    expect(bunOut?.preExistingFailures).toBeUndefined();
    expect(bunOut?.indeterminateFailures).toEqual(['a.test.ts']);
    const dir = root();
    try {
      const vitestLoad = await runMeasuredTest('vitest run "a.test.ts"', dir, 1000, (c) => {
        writeFileSync(
          c.match(/outputFile\.json="([^"]+)"/)![1]!,
          '{"numTotalTests":0,"numFailedTests":0,"testResults":[{"assertionResults":[]}]}',
        );
        return Promise.resolve({ code: 1, stdout: '', stderr: '' });
      });
      expect(vitestLoad.comparison).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Constraint 8: completeness only guards the pre-existing side.
  test.each<[string, string | undefined]>([
    ['no report', undefined],
    ['a cut-off report', cut],
    ['a report with wrong counts', onlyA.replace('tests="1"', 'tests="2"')],
  ])('a baseline run exiting 0 is a new failure: %s', async (_name, xml) => {
    const out = await checkWith(onlyA, { xml, stderr: '', code: 0 });
    expect(out?.ok).toBe(false);
    expect(out?.preExistingFailures).toBeUndefined();
    expect(out?.indeterminateFailures).toBeUndefined();
  });

  test('a run that exits partway is indeterminate with the real runner', async () => {
    const exits = `${failing('A')}test("B", () => process.exit(3));\n`;
    expect(await realTriage(exits, exits)).toBeNull();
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
              comparison: { kind: 'item-names' as const, names: ['A'] },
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
