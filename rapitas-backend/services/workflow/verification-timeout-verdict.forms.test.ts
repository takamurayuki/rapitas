/**
 * verification-timeout-verdict.forms.test
 *
 * Task 1860: what counts as "failed only because of time limits". The records come
 * from the real checks, runner and triage; only child process creation, the length
 * of the command limits and worktree removal are replaced.
 */
import { describe, expect, mock, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  BUN_TEST,
  NODE_TEST,
  fake,
  project,
  realSetTimeout,
  triageGit,
  type Behaviour,
} from './verification-timeout.test-harness';

mock.module('../agents/verification/runtime-smoke/playwright-worker-client', () => ({
  spawnPlaywrightWorker: () => ({
    launch: async () => {},
    close: async () => {},
    checkPath: async ({ url }: { url: string }) => {
      if (url.endsWith('/hang')) {
        throw new Error('playwright worker command "checkPath" timed out after 30000ms');
      }
      return {
        httpStatus: url.endsWith('/slow') ? 0 : 500,
        navigationError: url.endsWith('/slow') ? 'page.goto: Timeout 25000ms exceeded.' : null,
        pageErrors: [],
        consoleErrors: [],
        serverErrors: [],
        screenshotPath: null,
      };
    },
  }),
}));

const { withCommandEvidence } = await import('../agents/verification/command-evidence');
const { createCheckTimingLog, timeCheck, withCheckTimingLog } =
  await import('../agents/verification/check-timing');
const { formatProject } = await import('../agents/verification/verifier-project-format');
const { lintProject, mergeChecks } = await import('../agents/verification/verifier-project-lint');
const { testProject, typecheckProject } =
  await import('../agents/verification/verifier-project-typecheck-test');
const { waitForHealthy } = await import('../agents/verification/runtime-smoke/app-launcher');
const { runBrowserSmoke } = await import('../agents/verification/runtime-smoke/browser-smoke');
const { isTimeoutOnlyFailure } = await import('./verification-timeout-verdict');

type Commands = Parameters<typeof withCommandEvidence>[0];
type Check = NonNullable<Awaited<ReturnType<typeof testProject>>>;

/** Run one real check inside the evidence and timing scopes of a verification job. */
async function measure(
  name: 'lint' | 'typecheck' | 'test' | 'format',
  run: () => Promise<Check | null>,
) {
  const commands: Commands = [];
  const part = await withCommandEvidence(commands, () =>
    withCheckTimingLog(createCheckTimingLog(), () => timeCheck(name, run)),
  );
  // Let a killed child's close arrive, as it does before a job is recorded.
  await new Promise((resolve) => realSetTimeout(resolve, 30));
  const check = mergeChecks(name, part ? [part] : []);
  return { check, commands, verdict: isTimeoutOnlyFailure([check], commands) };
}

interface Form {
  /** Result of the first, project-wide run. */
  first?: Behaviour;
  /** Result of the triage re-run in the worktree / in the baseline. */
  rerun?: Behaviour;
  baseline?: Behaviour;
  /** The merge-base cannot be resolved, so triage is indeterminate. */
  noMergeBase?: boolean;
}

/** The test check of a project whose scoped run is cut off, with triage. */
async function cutTestRun(kind: 'node' | 'bun', label: string, form: Form = {}) {
  const file = kind === 'node' ? 'a.test.cjs' : 'b.test.ts';
  const dir = project(
    `${kind}-${label}`,
    { [file]: kind === 'node' ? NODE_TEST : BUN_TEST },
    kind === 'bun',
  );
  let runs = 0;
  fake.behave = (line, cwd) => {
    if (form.noMergeBase && line.startsWith('git merge-base')) return { code: 1 };
    const git = triageGit(dir, line, [file]);
    if (git) return git;
    if (cwd.includes('triage-')) return form.baseline ?? { code: 0 };
    const behaviour = ++runs === 1 ? (form.first ?? 'hang') : (form.rerun ?? { code: 0 });
    // A real bun run writes its junit report; the triage re-run is now measured (task 1864), so a
    // passing re-run without a report would read as an unreadable count.
    const outFile = /--reporter-outfile=("?)([^"\s]+)\1/.exec(line)?.[2];
    if (kind === 'bun' && runs > 1 && outFile && typeof behaviour === 'object' && !behaviour.code) {
      writeFileSync(
        outFile,
        `<testsuites tests="1" failures="0" errors="0" skipped="0"><testsuite name="s"><testcase name="a" file="${file}"/></testsuite></testsuites>`,
      );
    }
    return behaviour;
  };
  return measure('test', () => testProject(dir, dir, [file]));
}

describe('a test run cut off by its limit', () => {
  test('real checks mark timed out commands', async () => {
    process.env.RAPITAS_TEST_TRIAGE = '0';
    const { check, commands, verdict } = await cutTestRun('node', 'f1');
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatchObject({ check: 'test', timedOut: true });
    expect(check.ok).toBe(false);
    expect(verdict).toBe(true); // F1
  });

  test('F2: bun passes after triage, so there is no failure to reuse', async () => {
    const { check, verdict } = await cutTestRun('bun', 'f2');
    expect(check.ok).toBe(true);
    expect(verdict).toBe(false);
  });

  test('F3: node fails on the unread count alone', async () => {
    const { check, commands, verdict } = await cutTestRun('node', 'f3');
    expect(check.ok).toBe(false);
    expect(commands.filter((c) => c.timedOut)).toHaveLength(1);
    expect(commands.every((c) => c.check === 'test')).toBe(true);
    expect(verdict).toBe(true);
  });

  test('F4 and F7 are not timeout-only', async () => {
    const f4 = await cutTestRun('node', 'f4', { rerun: { code: 1 } });
    expect(f4.check.ok).toBe(false);
    expect(f4.verdict).toBe(false);

    process.env.RAPITAS_TEST_TRIAGE = '0';
    const files = { 'a.test.cjs': NODE_TEST, 'c.test.cjs': NODE_TEST };
    const dir = project('node-f7', files);
    fake.behave = (line) => (line.includes('a.test.cjs') ? 'hang' : { code: 1 });
    const f7 = await measure('test', () => testProject(dir, dir, Object.keys(files)));
    expect(f7.commands).toHaveLength(2);
    expect(f7.check.ok).toBe(false);
    expect(f7.verdict).toBe(false);
  });

  test.each([
    ['F5: node, also failing on the baseline', { rerun: { code: 1 }, baseline: { code: 1 } }],
    ['F6: node, triage indeterminate', { rerun: { code: 1 }, noMergeBase: true }],
  ])('%s is not timeout-only', async (name, form) => {
    const { check, verdict } = await cutTestRun('node', name.slice(0, 2), form);
    expect(check.ok).toBe(false);
    expect(verdict).toBe(false);
  });

  test.each([
    ['exit 1', [1, null]],
    ['a signal', [null, 'SIGKILL']],
  ])('killed child exit shape is ignored (%s)', async (name, shape) => {
    process.env.RAPITAS_TEST_TRIAGE = '0';
    fake.killShape = shape as [number | null, string | null];
    const { verdict } = await cutTestRun('node', `shape-${name.replace(' ', '-')}`);
    expect(verdict).toBe(true);
  });

  test('long output does not change the verdict', async () => {
    process.env.RAPITAS_TEST_TRIAGE = '0';
    const dir = project('node-long', { 'a.test.cjs': NODE_TEST });
    fake.behave = () => 'hang';
    const { check, commands } = await measure('test', () => testProject(dir, dir, ['a.test.cjs']));
    expect(isTimeoutOnlyFailure([{ ...check, details: 'x'.repeat(10_000) }], commands)).toBe(true);
    expect(isTimeoutOnlyFailure([{ ...check, details: '' }], commands)).toBe(true);
  });
});

describe('the other command checks', () => {
  test.each([
    ['lint', lintProject],
    ['typecheck', typecheckProject],
    ['format', formatProject],
  ] as const)('%s cut off is timeout-only, a real failure is not', async (name, run) => {
    const dir = project(`tool-${name}`, { 'x.ts': 'export {};\n' });
    fake.behave = () => 'hang';
    const cut = await measure(name, () => run(dir, dir, ['x.ts']));
    expect(cut.check.ok).toBe(false);
    expect(cut.verdict).toBe(true);

    fake.behave = () =>
      name === 'typecheck'
        ? { code: 2, stdout: 'x.ts(1,1): error TS2322: no' }
        : { code: 1, stdout: '[{"errorCount":1}]', stderr: '[warn] x.ts' };
    const real = await measure(name, () => run(dir, dir, ['x.ts']));
    expect(real.check.ok).toBe(false);
    expect(real.verdict).toBe(false);
  });

  test('a discarded scoped typecheck is not counted', async () => {
    const dir = project('scoped', { 'x.ts': 'export {};\n' });
    mkdirSync(join(dir, 'node_modules', 'bun-types'));
    fake.behave = (line) =>
      line.includes('.rapitas-verify-scoped-') ? { code: 1 } : ('hang' as const);
    const { commands, verdict } = await measure('typecheck', () =>
      typecheckProject(dir, dir, ['x.ts']),
    );
    expect(commands).toHaveLength(2);
    expect(verdict).toBe(true);
  });
});

describe('what never counts', () => {
  const failed = { name: 'test' as const, ran: true, ok: false, errorCount: 1, details: '' };
  const cut = {
    command: 'node --test',
    cwd: '.',
    exitCode: 255,
    signal: null,
    status: 'exited' as const,
    check: 'test',
    timedOut: true as const,
  };

  test('empty input is not reusable', () => {
    expect(isTimeoutOnlyFailure(undefined, undefined)).toBe(false);
    expect(isTimeoutOnlyFailure([], [cut])).toBe(false);
    expect(isTimeoutOnlyFailure([failed], [])).toBe(false);
    expect(isTimeoutOnlyFailure([failed], undefined)).toBe(false);
    expect(isTimeoutOnlyFailure([{ ...failed, ok: true }], [cut])).toBe(false);
    // An older run recorded neither the check name nor the mark.
    const { check: _check, timedOut: _timedOut, ...older } = cut;
    expect(isTimeoutOnlyFailure([failed], [older])).toBe(false);
  });

  test('advisory checks do not decide, and every deciding failure must qualify', () => {
    const scope = { ...failed, name: 'scope' as const };
    expect(isTimeoutOnlyFailure([failed, scope], [cut])).toBe(true);
    expect(isTimeoutOnlyFailure([scope], [cut])).toBe(false);
    const coverage = { ...failed, name: 'coverage' as const };
    expect(isTimeoutOnlyFailure([failed, coverage], [cut])).toBe(false);
    expect(isTimeoutOnlyFailure([{ ...failed, errorCount: 2 }], [cut])).toBe(false);
  });
});

describe('the runtime stage waits', () => {
  async function runtimeRecords(run: () => Promise<unknown>) {
    const commands: Commands = [];
    await withCommandEvidence(commands, () =>
      withCheckTimingLog(createCheckTimingLog(), () => timeCheck('runtime', run)),
    );
    return commands;
  }

  test('runtime deadline is recorded', async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new Error('refused');
    }) as unknown as typeof fetch;
    try {
      const health = await runtimeRecords(() => waitForHealthy('http://127.0.0.1:1', 5));
      expect(health).toHaveLength(1);
      expect(health[0]).toMatchObject({ check: 'runtime', timedOut: true });
      // An early abort (crashed app) is not a time limit.
      expect(
        await runtimeRecords(() => waitForHealthy('http://127.0.0.1:1', 5_000, {}, () => true)),
      ).toHaveLength(0);
      // An app that answered with server errors until the deadline failed for real.
      globalThis.fetch = (async () => ({ status: 500 })) as unknown as typeof fetch;
      expect(await runtimeRecords(() => waitForHealthy('http://127.0.0.1:1', 5))).toHaveLength(0);
    } finally {
      globalThis.fetch = realFetch;
    }
    for (const path of ['/slow', '/hang']) {
      const browser = await runtimeRecords(() => runBrowserSmoke('http://x', [path], 't1860'));
      expect(browser).toHaveLength(1);
      expect(browser[0]).toMatchObject({ check: 'runtime', timedOut: true });
    }
    expect(await runtimeRecords(() => runBrowserSmoke('http://x', ['/500'], 't1860'))).toEqual([]);
  });
});
