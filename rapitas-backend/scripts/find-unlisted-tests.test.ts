/**
 * find-unlisted-tests tests
 *
 * Covers the reverse-drift check: a backend test file that no required gate runs,
 * and that is not already pinned, must fail `pretest:ci`.
 */

import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join, resolve } from 'path';
import { collectTestFiles, runCheck } from './check-unlisted-tests';
import { getGate, type TestSuiteGate } from './ci-gates';
import { runTestSuiteGate } from './run-gate';
import {
  BASELINE_ACTIVE_COUNT,
  BASELINE_DISABLED_SHA256,
  BASELINE_SHA256,
  MAX_EXCLUSIONS,
  findUnlistedTests,
  hashBaseline,
  hashDisabled,
  hasViolations,
  isTestFilePath,
  parseBaseline,
  type UnlistedPins,
} from './find-unlisted-tests';
import { parseGateManifest } from './gate-manifest-parser';

const BACKEND_DIR = resolve(import.meta.dir, '..');

/** Pins that match `baselineText` exactly, so a case only trips what it targets. */
function pinsFor(baselineText: string, maxExclusions = 5): UnlistedPins {
  const baseline = parseBaseline(baselineText);
  return {
    baselineSha256: hashBaseline(baseline),
    baselineDisabledSha256: hashDisabled(baseline),
    baselineActiveCount: baseline.active.length,
    maxExclusions,
  };
}

function check(opts: {
  testFiles: string[];
  manifests?: string[][];
  exclusions?: unknown;
  baseline?: string;
  pins?: UnlistedPins;
}) {
  const baseline = opts.baseline ?? '';
  return findUnlistedTests({
    testFiles: opts.testFiles,
    manifests: opts.manifests ?? [],
    exclusions: opts.exclusions ?? [],
    baseline: parseBaseline(baseline),
    pins: opts.pins ?? pinsFor(baseline),
  });
}

const deferred = (path: string) => ({ path, kind: 'deferred', reason: 'needs a real database' });

describe('isTestFilePath', () => {
  it('accepts every naming form bun test picks up', () => {
    for (const name of ['a.test.ts', 'a_test.tsx', 'a.spec.js', 'a_spec.jsx', 'a.test.mjs']) {
      expect(isTestFilePath(`services/${name}`)).toBe(true);
    }
    expect(isTestFilePath('services/a.test.cjs')).toBe(true);
  });

  it('rejects support files and sources', () => {
    for (const name of ['a.ts', 'a.test-support.ts', 'a.fixture.ts', 'test.ts', 'a.test.json']) {
      expect(isTestFilePath(`services/${name}`)).toBe(false);
    }
  });
});

describe('findUnlistedTests', () => {
  it('reports a test that no list, exclusion or baseline covers', () => {
    const report = check({ testFiles: ['a.test.ts', 'b.test.ts'], manifests: [['a.test.ts']] });
    expect(report.unlisted).toEqual(['b.test.ts']);
    expect(hasViolations(report)).toBe(true);
  });

  it('accepts a test covered by any of the manifests, an exclusion or the baseline', () => {
    const report = check({
      testFiles: ['a.test.ts', 'b.test.ts', 'c.test.ts', 'd.test.ts', 'e.test.ts'],
      manifests: [['a.test.ts'], ['b.test.ts'], ['c.test.ts']],
      exclusions: [deferred('d.test.ts')],
      baseline: 'e.test.ts\n',
    });
    expect(hasViolations(report)).toBe(false);
  });

  it('has nothing to report for an empty repository', () => {
    expect(hasViolations(check({ testFiles: [] }))).toBe(false);
  });

  it('matches paths exactly, not as substrings', () => {
    const report = check({
      testFiles: ['scripts/run-gate.test.ts'],
      manifests: [['run-gate.test.ts']],
    });
    expect(report.unlisted).toEqual(['scripts/run-gate.test.ts']);
  });

  it('treats backslashes and CRLF the same as slashes and LF', () => {
    const lf = '# c\nservices/a.test.ts\n-services/old.test.ts\n';
    const crlf = '# c\r\nservices\\a.test.ts\r\n-services\\old.test.ts\r\n';
    expect(hashBaseline(parseBaseline(crlf))).toBe(hashBaseline(parseBaseline(lf)));
    const report = check({
      testFiles: ['services\\a.test.ts', 'services\\b.test.ts'],
      manifests: [['services/b.test.ts']],
      baseline: crlf,
      pins: pinsFor(lf),
    });
    expect(hasViolations(report)).toBe(false);
  });
});

describe('baseline ratchet', () => {
  const original = 'a.test.ts\nb.test.ts\n';
  const files = ['a.test.ts', 'b.test.ts', 'c.test.ts'];

  it('fails when a line is added', () => {
    const report = check({
      testFiles: files,
      baseline: `${original}c.test.ts\n`,
      pins: pinsFor(original),
    });
    expect(report.pinMismatches.join('\n')).toContain('sha256');
  });

  it('fails when one line is swapped for another at the same count', () => {
    const report = check({
      testFiles: files,
      baseline: 'a.test.ts\nc.test.ts\n',
      pins: pinsFor(original),
    });
    expect(report.pinMismatches.join('\n')).toContain('sha256');
  });

  it('passes when a line is disabled and the pinned count is lowered with it', () => {
    const report = check({
      testFiles: files.slice(0, 2),
      manifests: [['a.test.ts']],
      baseline: '-a.test.ts\nb.test.ts\n',
      pins: {
        ...pinsFor(original),
        baselineActiveCount: 1,
        baselineDisabledSha256: hashDisabled(parseBaseline('-a.test.ts\n')),
      },
    });
    expect(hasViolations(report)).toBe(false);
  });

  it('fails when a line is disabled but the pinned count is not lowered', () => {
    const report = check({
      testFiles: files.slice(0, 2),
      baseline: '-a.test.ts\nb.test.ts\n',
      pins: pinsFor(original),
    });
    expect(report.pinMismatches.join('\n')).toContain('active');
    // A disabled line no longer covers its file.
    expect(report.unlisted).toEqual(['a.test.ts']);
  });

  it('asks to disable an active line that is gone, listed or excluded', () => {
    const baseline = 'excluded.test.ts\ngone.test.ts\nlisted.test.ts\n';
    const report = check({
      testFiles: ['excluded.test.ts', 'listed.test.ts'],
      manifests: [['listed.test.ts']],
      exclusions: [deferred('excluded.test.ts')],
      baseline,
    });
    expect(report.staleBaseline.map((line) => line.split(' ')[0])).toEqual([
      'excluded.test.ts',
      'gone.test.ts',
      'listed.test.ts',
    ]);
  });

  it('treats a moved file as a new test', () => {
    const report = check({ testFiles: ['new/a.test.ts'], baseline: 'old/a.test.ts\n' });
    expect(report.unlisted).toEqual(['new/a.test.ts']);
    expect(report.staleBaseline).toHaveLength(1);
  });

  // Committed state: `gone` was deleted and `promoted` moved into a manifest, both disabled.
  const shrunk = '-gone.test.ts\n-promoted.test.ts\nkeep.test.ts\nother.test.ts\n';

  // Every row keeps the entry set and the active count, or only turns a line back on.
  it.each([
    {
      name: 'revives a deleted test in exchange for promoting another',
      baseline: 'gone.test.ts\n-promoted.test.ts\n-keep.test.ts\nother.test.ts\n',
      testFiles: ['gone.test.ts', 'promoted.test.ts', 'keep.test.ts', 'other.test.ts'],
      listed: ['promoted.test.ts', 'keep.test.ts'],
    },
    {
      name: 'drops a promoted test from the gate by retiring another line instead',
      baseline: '-gone.test.ts\npromoted.test.ts\n-keep.test.ts\nother.test.ts\n',
      testFiles: ['promoted.test.ts', 'keep.test.ts', 'other.test.ts'],
      listed: ['keep.test.ts'],
    },
    {
      name: 'exchanges two disabled lines for two active ones',
      baseline: 'gone.test.ts\npromoted.test.ts\n-keep.test.ts\n-other.test.ts\n',
      testFiles: ['gone.test.ts', 'promoted.test.ts', 'keep.test.ts', 'other.test.ts'],
      listed: ['keep.test.ts', 'other.test.ts'],
    },
    {
      name: 'turns one disabled line back on',
      baseline: 'gone.test.ts\n-promoted.test.ts\nkeep.test.ts\nother.test.ts\n',
      testFiles: ['gone.test.ts', 'promoted.test.ts', 'keep.test.ts', 'other.test.ts'],
      listed: ['promoted.test.ts'],
    },
  ])('fails when a change $name', ({ baseline, testFiles, listed }) => {
    // Spread: it.each infers readonly tuples, which the mutable string[] parameters reject.
    const report = check({
      testFiles: [...testFiles],
      manifests: [[...listed]],
      baseline,
      pins: pinsFor(shrunk),
    });
    // Nothing but the pins can see these: every file is covered and no line is stale.
    expect(report.unlisted).toEqual([]);
    expect(report.staleBaseline).toEqual([]);
    expect(report.pinMismatches).not.toEqual([]);
  });
});

describe('exclusions', () => {
  const run = (exclusions: unknown, manifests: string[][] = []) =>
    check({ testFiles: ['a.test.ts'], manifests, exclusions });

  it('rejects an empty reason, an unknown kind and a missing path', () => {
    expect(run([{ ...deferred('a.test.ts'), reason: '  ' }]).invalidExclusions).toHaveLength(1);
    expect(run([{ ...deferred('a.test.ts'), kind: 'later' }]).invalidExclusions).toHaveLength(1);
    expect(run([{ kind: 'deferred', reason: 'x' }]).invalidExclusions).toHaveLength(1);
    expect(run([null]).invalidExclusions).toHaveLength(1);
  });

  it('requires a taskId for known-failing', () => {
    const entry = { path: 'a.test.ts', kind: 'known-failing', reason: 'windows paths' };
    expect(run([entry]).invalidExclusions).toHaveLength(1);
    expect(run([{ ...entry, taskId: 0 }]).invalidExclusions).toHaveLength(1);
    expect(run([{ ...entry, taskId: 12 }]).invalidExclusions).toEqual([]);
  });

  it('rejects a file that is not an array', () => {
    expect(run({}).invalidExclusions).toHaveLength(1);
  });

  it('rejects a path listed twice in the exclusions', () => {
    const report = run([deferred('a.test.ts'), deferred('a.test.ts')]);
    expect(report.invalidExclusions).toHaveLength(1);
  });

  it('reports a path that does not exist', () => {
    const report = run([deferred('a.test.ts'), deferred('gone.test.ts')]);
    expect(report.staleExclusions).toEqual(['gone.test.ts']);
  });

  it('reports a path that is also in a manifest', () => {
    const report = run([deferred('a.test.ts')], [['a.test.ts']]);
    expect(report.doubleBooked).toEqual(['a.test.ts']);
  });

  it('allows exactly the pinned maximum and fails one above it', () => {
    const base = { testFiles: ['a.test.ts'], exclusions: [deferred('a.test.ts')] };
    expect(hasViolations(check({ ...base, pins: pinsFor('', 1) }))).toBe(false);
    expect(check({ ...base, pins: pinsFor('', 0) }).pinMismatches.join('\n')).toContain('maximum');
  });
});

describe('runCheck on a fixture tree', () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  function fixture(files: Record<string, string>): string {
    const root = mkdtempSync(join(tmpdir(), 'unlisted-'));
    roots.push(root);
    const all = {
      'scripts/ci-gate-tests.txt': 'services/a.test.ts\r\n',
      'scripts/route-regression-tests.txt': '# none\n',
      'scripts/sqlite-compat-tests.txt': '# none\n',
      'scripts/ci-gate-unlisted-exclusions.json': '[]\n',
      'scripts/ci-gate-unlisted-baseline.txt': '# none\n',
      'services/a.test.ts': '',
      ...files,
    };
    for (const [path, text] of Object.entries(all)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    return root;
  }

  const silent = () => {};
  const run = (root: string) => runCheck(root, pinsFor('# none\n'), silent);

  it('exits non-zero with the unregistered path, and zero once it is gone', () => {
    const root = fixture({ 'services/new.test.ts': '' });
    const lines: string[] = [];
    expect(runCheck(root, pinsFor('# none\n'), (line) => lines.push(line))).toBe(1);
    expect(lines.join('\n')).toContain('services/new.test.ts');
    rmSync(join(root, 'services/new.test.ts'));
    expect(run(root)).toBe(0);
  });

  it('fails when a manifest, the baseline or the exclusions cannot be read', () => {
    for (const name of [
      'sqlite-compat-tests.txt',
      'ci-gate-unlisted-baseline.txt',
      'ci-gate-unlisted-exclusions.json',
    ]) {
      const root = fixture({});
      rmSync(join(root, 'scripts', name));
      expect(run(root)).toBe(1);
    }
  });

  it('fails on exclusions that are not valid JSON', () => {
    expect(run(fixture({ 'scripts/ci-gate-unlisted-exclusions.json': '[' }))).toBe(1);
  });

  it('skips dependencies, generated output, coverage, dot dirs and integration tests', () => {
    const root = fixture({
      'node_modules/x/x.test.ts': '',
      'generated/g.test.ts': '',
      'coverage/c.test.ts': '',
      '.tmp/t.test.ts': '',
      'tests/integration/i.test.ts': '',
      'tests/unit/u.test.ts': '',
    });
    expect(collectTestFiles(root)).toEqual(['services/a.test.ts', 'tests/unit/u.test.ts']);
  });

  it('skips generated and coverage only at the root, where they hold build output', () => {
    const root = fixture({
      'src/generated/new.test.ts': '',
      'services/coverage/new.test.ts': '',
      'services/node_modules/x.test.ts': '',
    });
    expect(collectTestFiles(root)).toEqual([
      'services/a.test.ts',
      'services/coverage/new.test.ts',
      'src/generated/new.test.ts',
    ]);
  });

  it('mirrors the pathIgnorePatterns declared in bunfig.toml', () => {
    const bunfig = readFileSync(join(BACKEND_DIR, 'bunfig.toml'), 'utf-8');
    expect(bunfig).toContain('pathIgnorePatterns = ["tests/integration/**"]');
  });
});

describe('this repository', () => {
  it('runs the check from pretest:ci, so a violation stops test:ci', () => {
    const pkg = JSON.parse(readFileSync(join(BACKEND_DIR, 'package.json'), 'utf-8')) as {
      scripts: Record<string, string>;
    };
    expect(pkg.scripts['pretest:ci']).toBe(
      'node scripts/check-test-isolation.cjs && bun scripts/check-unlisted-tests.ts',
    );
  });

  it('has no violation against the committed pins', () => {
    const lines: string[] = [];
    const pins = {
      baselineSha256: BASELINE_SHA256,
      baselineDisabledSha256: BASELINE_DISABLED_SHA256,
      baselineActiveCount: BASELINE_ACTIVE_COUNT,
      maxExclusions: MAX_EXCLUSIONS,
    };
    const code = runCheck(BACKEND_DIR, pins, (line) => lines.push(line));
    expect({ code, lines: code === 0 ? [] : lines }).toEqual({ code: 0, lines: [] });
  });

  it('would have reported the ordering test before it was added to the gate', () => {
    const target = 'routes/workflow/workflow-auto-commit-publish-guard.parallel-merge.test.ts';
    const read = (name: string) => readFileSync(join(BACKEND_DIR, 'scripts', name), 'utf-8');
    const report = (gate: string[]) =>
      findUnlistedTests({
        testFiles: [target],
        manifests: [
          gate,
          parseGateManifest(read('route-regression-tests.txt')),
          parseGateManifest(read('sqlite-compat-tests.txt')),
        ],
        exclusions: [],
        baseline: parseBaseline(read('ci-gate-unlisted-baseline.txt')),
        pins: pinsFor(read('ci-gate-unlisted-baseline.txt')),
      }).unlisted;
    const gate = parseGateManifest(read('ci-gate-tests.txt'));

    expect(report(gate.filter((path) => path !== target))).toEqual([target]);
    expect(report(gate)).toEqual([]);
  });

  it('runs the ordering test and this test in the required gate', () => {
    const manifest = readFileSync(join(BACKEND_DIR, 'scripts/ci-gate-tests.txt'), 'utf-8')
      .split('\n')
      .map((line) => line.trim());
    expect(manifest).toContain(
      'routes/workflow/workflow-auto-commit-publish-guard.parallel-merge.test.ts',
    );
    expect(manifest).toContain('scripts/find-unlisted-tests.test.ts');
  });

  it.each([
    [
      'utils/common',
      'backend-tests',
      [
        'branch-name-generator',
        'cli-path-resolver',
        'error-messages',
        'http-status',
        'human-source',
        'json-extractor',
        'mojibake-detector',
        'pid-alive',
        'shutdown-error.generated',
        'shutdown-error',
        'task-commit-subject',
        'type-guards',
        'windows-shell-escape',
      ],
    ],
    [
      'services/goals',
      'backend-tests',
      [
        'goal-insights.edge',
        'goal-insights',
        'goal-reflection',
        'reflection-prompt-settings',
        'reflection-prompt',
      ],
    ],
    [
      'services/intake',
      'backend-tests',
      [
        'criteria-autofix.reachable',
        'criteria-autofix',
        'intake-criteria-check',
        'intake-gate.enrich-cap',
        'intake-gate',
        'intake-policy',
        'intake-question-template',
        'intake-required-spec',
        'spec-coherence-checker',
        'spec-quality-checker',
      ],
    ],
    ['services/intake', 'sqlite-tests', ['intake-gate.criteria-race']],
  ])(
    'runs the promoted %s tests through %s and retires their baseline lines',
    async (dir, gateId, names) => {
      const promoted = names.map((name) => `${dir}/${name}.test.ts`);
      // What scripts/run-gate.ts really hands to `bun test` for a gate; only the spawn is faked.
      const filesRunBy = async (id: string) => {
        let argv: string[] = [];
        // A non-zero exit returns before the coverage floor, which a fake run cannot feed.
        const spawn = ((cmd: string[]) => {
          argv = cmd;
          return { exited: Promise.resolve(7) };
        }) as unknown as typeof Bun.spawn;
        expect(await runTestSuiteGate(getGate(id) as TestSuiteGate, null, { spawn })).toBe(7);
        return argv;
      };
      const gate = await filesRunBy(gateId);
      // A test listed in both would also run in the job that cannot resolve its client.
      const other = await filesRunBy(gateId === 'sqlite-tests' ? 'backend-tests' : 'sqlite-tests');
      const baseline = parseBaseline(
        readFileSync(join(BACKEND_DIR, 'scripts/ci-gate-unlisted-baseline.txt'), 'utf-8'),
      );

      expect(promoted.filter((path) => !gate.includes(path))).toEqual([]);
      expect(promoted.filter((path) => other.includes(path))).toEqual([]);
      expect(promoted.filter((path) => !baseline.disabled.includes(path))).toEqual([]);
      expect(promoted.filter((path) => baseline.active.includes(path))).toEqual([]);
    },
  );
});
