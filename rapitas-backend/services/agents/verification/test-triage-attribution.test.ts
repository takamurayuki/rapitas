/**
 * test-triage-attribution.test
 *
 * When the baseline comparison is unavailable, a failing test this change ADDED
 * is still attributed to the change (task 2144). Uses real temporary git
 * repositories and real `bun test` runs; only the baseline worktree is faked.
 */
import { describe, test, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import * as projectChecks from './verifier-project-typecheck-test';
import { runAutomatedVerification } from './automated-verifier';
import { triageTestFailures, type TriageRunnerOpts } from './test-triage';
import { buildTriagedTestCheck } from './test-triage-report';

// Imported per case so that, against the base commit, only these cases fail on a
// missing module and the behavioural cases still fail for the real reason.
const attribution = () => import('./test-triage-attribution');

const TIMEOUT_MS = 60_000;
const PASS = `import { test, expect } from 'bun:test';\ntest('p', () => expect(1).toBe(1));\n`;
const FAIL = `import { test, expect } from 'bun:test';\ntest('f', () => expect(1).toBe(2));\n`;

/** A setup that always fails, so the baseline comparison is unavailable. */
const NO_BASELINE: TriageRunnerOpts = {
  createWorktreeFn: async () => true,
  setupWorktreeFn: async () => false,
  removeWorktreeFn: async () => {},
  retryDelayMs: 0,
};

let repo = '';

function git(...args: string[]): void {
  execFileSync(
    'git',
    [
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@example.invalid',
      '-c',
      'core.autocrlf=false',
      ...args,
    ],
    { cwd: repo, stdio: 'pipe' },
  );
}

function write(file: string, content: string): void {
  mkdirSync(dirname(join(repo, file)), { recursive: true });
  writeFileSync(join(repo, file), content);
}

function commit(message: string): void {
  git('add', '-A');
  git('commit', '-q', '-m', message);
}

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'triage-attr-'));
  git('init', '-q', '-b', 'develop');
  write('package.json', JSON.stringify({ name: 'fx', scripts: { test: 'bun test' } }));
  write('old-fail.test.ts', FAIL);
  write('ok.test.ts', PASS);
  commit('base');
  git('checkout', '-q', '-b', 'feature');
});

afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
});

const runTestCheck = (relFiles: string[]) =>
  projectChecks.testProject(repo, repo, relFiles, { triageOpts: NO_BASELINE });

describe('testProject without a baseline', () => {
  test(
    'untracked added test fails the check when the baseline is unavailable',
    async () => {
      write('added.test.ts', FAIL);
      const check = await runTestCheck(['added.test.ts']);
      expect(check?.ok).toBe(false);
      expect(check?.errorCount).toBe(1);
      expect(check?.indeterminate).toBeUndefined();
      expect(check?.indeterminateFailures).toBeUndefined();
    },
    TIMEOUT_MS,
  );

  test(
    'committed added test fails the check when the baseline is unavailable',
    async () => {
      write('added.test.ts', FAIL);
      commit('add');
      const check = await runTestCheck(['added.test.ts']);
      expect(check?.ok).toBe(false);
      expect(check?.errorCount).toBe(1);
      expect(check?.indeterminateFailures).toBeUndefined();
    },
    TIMEOUT_MS,
  );

  test(
    'lists only the failing pre-existing files as indeterminate',
    async () => {
      const check = await runTestCheck(['old-fail.test.ts', 'ok.test.ts']);
      expect(check?.ok).toBe(true);
      expect(check?.indeterminate).toBe(true);
      expect(check?.indeterminateFailures).toEqual(['old-fail.test.ts']);
    },
    TIMEOUT_MS,
  );

  test(
    'mixed failures count added files and keep the rest indeterminate',
    async () => {
      write('added.test.ts', FAIL);
      const check = await runTestCheck(['added.test.ts', 'old-fail.test.ts', 'ok.test.ts']);
      expect(check?.ok).toBe(false);
      expect(check?.errorCount).toBe(1);
      expect(check?.indeterminate).toBe(true);
      expect(check?.indeterminateFailures).toEqual(['old-fail.test.ts']);
      expect(check?.details).toContain('added.test.ts');
    },
    TIMEOUT_MS,
  );
});

// A file the base already has is not added, even when git reports it as untracked.
describe('testProject without a baseline, pre-existing files that look untracked', () => {
  const scenarios: [string, () => void][] = [
    [
      'untracked existing test stays indeterminate',
      () => git('rm', '-q', '--cached', 'old-fail.test.ts'),
    ],
    [
      'deleted then recreated test stays indeterminate',
      () => {
        git('rm', '-q', 'old-fail.test.ts');
        git('commit', '-q', '-m', 'delete');
        write('old-fail.test.ts', FAIL);
      },
    ],
    [
      'renamed test restored at its old path stays indeterminate',
      () => {
        git('mv', 'old-fail.test.ts', 'moved.test.ts');
        commit('move');
        write('old-fail.test.ts', FAIL);
      },
    ],
  ];

  for (const [name, arrange] of scenarios) {
    test(
      name,
      async () => {
        arrange();
        const check = await runTestCheck(['old-fail.test.ts']);
        expect(check?.ok).toBe(true);
        expect(check?.errorCount).toBe(0);
        expect(check?.indeterminateFailures).toEqual(['old-fail.test.ts']);
      },
      TIMEOUT_MS,
    );
  }
});

describe('findAddedTestFiles', () => {
  const find = async (files: string[], root = repo, base?: string) =>
    (await attribution()).findAddedTestFiles(repo, root, files, base);

  test('detects an added file with a non-ascii name', async () => {
    write('追加した.test.ts', PASS);
    expect(await find(['追加した.test.ts', 'ok.test.ts'])).toEqual(['追加した.test.ts']);
    commit('add');
    expect(await find(['追加した.test.ts'])).toEqual(['追加した.test.ts']);
  });

  test('matches added files under a nested project root', async () => {
    write('packages/app/src/new.test.ts', PASS);
    expect(await find(['src/new.test.ts'], join(repo, 'packages', 'app'))).toEqual([
      'src/new.test.ts',
    ]);
  });

  test('treats a renamed test as added', async () => {
    renameSync(join(repo, 'ok.test.ts'), join(repo, 'renamed.test.ts'));
    commit('rename');
    expect(await find(['renamed.test.ts'])).toEqual(['renamed.test.ts']);
  });

  test('uses the preferred base branch to decide what is added', async () => {
    git('checkout', '-q', '-b', 'release');
    write('on-release.test.ts', PASS);
    commit('release');
    git('checkout', '-q', '-b', 'topic');
    write('mine.test.ts', PASS);
    commit('mine');
    const files = ['on-release.test.ts', 'mine.test.ts'];
    expect(await find(files, repo, 'release')).toEqual(['mine.test.ts']);
  });

  test('adds nothing when the base tree cannot be read', async () => {
    const tree = execFileSync('git', ['rev-parse', 'develop^{tree}'], { cwd: repo })
      .toString()
      .trim();
    rmSync(join(repo, '.git', 'objects', tree.slice(0, 2), tree.slice(2)), { force: true });
    write('new.test.ts', PASS);
    expect(await find(['new.test.ts'])).toEqual([]);
  });

  test('stays indeterminate when git cannot confirm additions', async () => {
    const { attributeWithoutBaseline } = await attribution();
    rmSync(join(repo, '.git'), { recursive: true, force: true });
    expect(await find(['ok.test.ts'])).toEqual([]);
    expect(await attributeWithoutBaseline(repo, repo, ['ok.test.ts'])).toBeNull();
    const throwing = async () => {
      throw new Error('boom');
    };
    expect(await attributeWithoutBaseline(repo, repo, ['a.test.ts'], null, throwing)).toBeNull();
  });
});

describe('triageTestFailures without a baseline', () => {
  const run = (opts: TriageRunnerOpts, failing = true) =>
    triageTestFailures('/root', '/workdir', ['new.test.ts', 'old.test.ts'], {
      ...NO_BASELINE,
      resolveBaseCommitFn: async () => 'basehash',
      getMainRepoRootFn: async () => '/fake/main',
      isTestFileFailingFn: async () => failing,
      findAddedFilesFn: async () => ['new.test.ts'],
      ...opts,
    });

  test('every give-up path attributes added files', async () => {
    const paths: TriageRunnerOpts[] = [
      { resolveBaseCommitFn: async () => null },
      { getMainRepoRootFn: async () => null },
      { createWorktreeFn: async () => false },
      { setupWorktreeFn: async () => false },
      { setupWorktreeFn: async () => 'no-manifest' },
      {
        createWorktreeFn: async () => {
          throw new Error('boom');
        },
      },
    ];
    for (const opts of paths) {
      expect(await run(opts)).toEqual({
        preExisting: [],
        newFailures: ['new.test.ts'],
        unattributed: ['old.test.ts'],
      });
    }
  });

  test('returns null when nothing failing was added', async () => {
    let reported: string[] | undefined;
    const result = await run({
      findAddedFilesFn: async () => [],
      onCurrentFailing: (files) => {
        reported = files;
      },
    });
    expect(result).toBeNull();
    expect(reported).toEqual(['new.test.ts', 'old.test.ts']);
    expect(await run({}, false)).toEqual({ preExisting: [], newFailures: [] });
  });
});

describe('buildTriagedTestCheck without a baseline', () => {
  test('keeps the added file name when details are truncated', () => {
    const check = buildTriagedTestCheck({
      triage: { preExisting: [], newFailures: ['added.test.ts'], unattributed: [] },
      scopedFiles: ['added.test.ts'],
      rawFailures: ['x'.repeat(5000)],
      commandCount: 1,
      maxDetailChars: 200,
    });
    expect(check.details.length).toBeLessThanOrEqual(200);
    expect(check.details).toContain('added.test.ts');
    expect(check.indeterminate).toBeUndefined();
  });
});

describe('runAutomatedVerification wiring', () => {
  test(
    'runAutomatedVerification passes the preferred base branch to the triage',
    async () => {
      write('source.ts', 'export const value = 1;\n');
      const spy = spyOn(projectChecks, 'testProject').mockResolvedValue(null);
      try {
        await runAutomatedVerification(repo, { preferredBaseBranch: 'develop' });
        expect(spy.mock.calls[0]?.[3]?.triageOpts?.preferredBaseBranch).toBe('develop');
      } finally {
        spy.mockRestore();
      }
    },
    TIMEOUT_MS,
  );
});
