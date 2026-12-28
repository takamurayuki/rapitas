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
  const bunXml = (...cases: string[]) => `<testsuites>${cases.join('')}</testsuites>`;
  const testcase = (classname: string, name: string, body = '<failure />') =>
    `<testcase name="${name}" classname="${classname}" line="1">${body}</testcase>`;
  const bun = (...cases: string[]) => readFailedNames('bun', bunXml(...cases), '/p', 'a.test.ts');
  const vitest = (raw: string) => readFailedNames('vitest', raw, '/p', 'a.test.ts');
  const NONE = { names: [], ambiguous: false };

  test('readFailedNames returns nothing for unreadable reports', () => {
    expect(readFailedNames('bun', '', '/p', 'a.test.ts')).toEqual(NONE);
    expect(bun(testcase('s', 'ok', ''))).toEqual(NONE);
    expect(vitest('{broken')).toEqual(NONE);
    expect(vitest('null')).toEqual(NONE);
    expect(vitest('{"testResults":[null,{}]}')).toEqual(NONE);
    expect(vitest('{"testResults":[{"assertionResults":[null]}]}')).toEqual(NONE);
    // a failed item without a title still counts, so it cannot vanish from the comparison
    const untitled = '{"testResults":[{"assertionResults":[{"status":"failed"}]}]}';
    expect(vitest(untitled).names).toEqual(['[""]']);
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
      JSON.stringify({
        testResults: [
          {
            assertionResults: [
              { status: 'failed', ancestorTitles: ['s'], title: 'A' },
              { status, ancestorTitles: ['s'], title: 'A' },
            ],
          },
        ],
      });
    expect(vitest(json('passed')).ambiguous).toBe(true);
    for (const directive of ['', ' # SKIP', ' # TODO']) {
      const tap = `TAP version 13\nnot ok 1 - A\nok 2 - A${directive}\n`;
      expect(parseNodeTapFailures(tap, '/p', 'a.test.cjs').ambiguous).toBe(true);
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
    expect(
      vitest(JSON.stringify({ testResults: [{ assertionResults: [titled] }] })).ambiguous,
    ).toBe(true);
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
    expect(parseNodeTapFailures(tap, cwd, 'a.test.cjs')).toEqual({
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
        JSON.stringify({
          testResults: [
            {
              assertionResults: statuses.map((status) => ({
                status,
                ancestorTitles: ['s'],
                title: 'x',
              })),
            },
          ],
        }),
      );
    try {
      const single = await vitestRun('failed');
      expect(single.failedNames).toEqual(['["s","x"]']);
      expect(single.ambiguousNames).toBeUndefined();
      expect((await vitestRun('failed', 'passed')).ambiguousNames).toBe(true);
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
      expect(result.ambiguousNames).toBe(true);
      // a load error is the file's own entry, which is not a test item
      writeFileSync(join(dir, 'a.test.cjs'), "require('node:test'); require('./no-such');\n");
      const broken = await measureTestFile('a.test.cjs', dir);
      expect(broken.failed).toBe(true);
      expect(broken.failedNames).toBeUndefined();
      expect(broken.ambiguousNames).toBeUndefined();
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
          Promise.resolve(
            at === '/w'
              ? { failed: true, failedNames: ['A'], ambiguousNames: true }
              : { failed: false, passedCount: 1 },
          ),
      });
      expect(triage?.newFailures).toEqual(['a.test.ts']);
    } finally {
      rmSync(main, { recursive: true, force: true });
    }
  });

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
