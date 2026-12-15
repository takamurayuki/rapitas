/**
 * Task 1611 end to end: one real AutoMergeWatcher tick (process → handleCiFailure
 * → attemptCiRepair → verify.md) against a faked `gh`. A PR whose required checks
 * are green but whose aggregate `CodeQL` check is red must be repaired with its
 * open CodeQL alerts instead of being merged or completed. The mocks live in
 * watcher-harness.
 *
 * Run this file on its own: bun's mock.module is process-global.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import {
  HEAD,
  PR,
  alert,
  completeTaskRow,
  enqueue,
  mergePullRequest,
  resetWorld,
  world,
} from './watcher-harness';

// The snapshot is its own gh call; these fakes answer gh by command, so it is answered 'unknown' here.
mock.module('../auto-merge/pr-snapshot', () => ({
  readPrSnapshot: async () => null,
  snapshotFromJson: () => null,
}));
process.env.RAPITAS_AUTOMERGE_CHECKS = 'Test Backend';
// Imported after the harness so the watcher loads against its mocks.
const { AutoMergeWatcher } = await import('../auto-merge-watcher');
const tick = () => AutoMergeWatcher.getInstance().tick();

const green = { name: 'Test Backend', bucket: 'pass' };
const codeqlRed = { name: 'CodeQL', bucket: 'fail' };
const rows = (cause: string) => world.transitions.filter((t) => t.cause === cause);
const skipReasons = () =>
  rows('auto_merge_codeql_skipped').map(
    (t) => (JSON.parse(t.metadata) as { reason: string }).reason,
  );
const apiCalls = () => world.gh.calls.filter((c) => c.startsWith('api '));

beforeEach(() => resetWorld([green, codeqlRed]));

/** The PR was repaired: bounced once, neither merged nor completed. */
function expectRepaired() {
  expect(rows('ci_repair')).toHaveLength(1);
  expect(enqueue).toHaveBeenCalledTimes(1);
  expect(mergePullRequest).not.toHaveBeenCalled();
  expect(completeTaskRow).not.toHaveBeenCalled();
}

/** Nothing was repaired and the PR was merged as before this task. */
function expectMergedAsBefore() {
  expect(rows('ci_repair')).toHaveLength(0);
  expect(world.verify).toBe('');
  expect(mergePullRequest).toHaveBeenCalledTimes(1);
}

describe('required checks green, CodeQL red (acceptance 1)', () => {
  test('repairs with the rule, description, file and line of the alert', async () => {
    await tick();

    expectRepaired();
    expect(world.verify).toContain('js/file-system-race');
    expect(world.verify).toContain('Potential file system race condition');
    expect(world.verify).toContain('rapitas-backend/services/worktree-changes.ts');
    expect(world.verify).toContain('行: 124');
    expect(world.verify).toContain('失敗チェック: CodeQL');
    expect(apiCalls().some((c) => c.includes(`ref=refs/pull/${PR}/merge&state=open`))).toBe(true);
  });

  test('pr mode repairs instead of completing the task', async () => {
    world.mode = 'pr';
    await tick();
    expectRepaired();
  });

  test('a stop landing while the alerts are read prevents the repair', async () => {
    world.continueAnswers = [true, false];
    await tick();

    expect(rows('ci_repair')).toHaveLength(0);
    expect(mergePullRequest).not.toHaveBeenCalled();
  });

  test('a head that moves during the read neither repairs nor merges', async () => {
    world.gh.heads = [HEAD, 'b'.repeat(40)];
    await tick();

    expect(rows('ci_repair')).toHaveLength(0);
    expect(mergePullRequest).not.toHaveBeenCalled();
    expect(skipReasons()).toEqual([]);
  });
});

describe('unreadable or empty alerts (acceptance 2)', () => {
  test.each([
    ['gh api fails', new Error('HTTP 403')],
    ['invalid JSON', 'not json'],
  ])('%s → alerts_unreadable, no repair', async (_label, answer) => {
    world.gh.prAlerts = answer;
    await tick();

    expect(skipReasons()).toEqual(['alerts_unreadable']);
    expectMergedAsBefore();
  });

  test('zero CodeQL alerts → no_alerts, no repair', async () => {
    world.gh.prAlerts = [];
    await tick();

    expect(skipReasons()).toEqual(['no_alerts']);
    expectMergedAsBefore();
  });

  test('neither the PR files nor the base alerts readable → scope_unreadable', async () => {
    world.gh.files = new Error('boom');
    world.gh.baseAlerts = new Error('boom');
    await tick();

    expect(skipReasons()).toEqual(['scope_unreadable']);
    expectMergedAsBefore();
  });

  test('the reason is recorded once per head across two ticks', async () => {
    world.gh.prAlerts = [];
    await tick();
    await tick();
    expect(rows('auto_merge_codeql_skipped')).toHaveLength(1);
  });
});

describe('other tools and advisory checks (acceptance 3)', () => {
  test('advisory reds alone neither repair nor call the alert API', async () => {
    world.gh.checks = [
      green,
      { name: 'zizmor', bucket: 'fail' },
      { name: 'osv-scanner', bucket: 'fail' },
      { name: 'Full Suite (Advisory)', bucket: 'fail' },
    ];
    await tick();

    expect(apiCalls()).toEqual([]);
    expectMergedAsBefore();
  });

  test('alerts of other tools never reach the instructions', async () => {
    world.gh.prAlerts = [
      alert(7, 'rapitas-backend/services/worktree-changes.ts'),
      alert(8, 'zizmor-target.yml', 'zizmor', 'zizmor/unpinned-uses'),
      alert(9, 'osv-target.lock', 'osv-scanner', 'CVE-2026-0001'),
      alert(10, 'trivy-target.lock', 'Trivy', 'CVE-2026-0002'),
    ];
    await tick();

    expectRepaired();
    expect(world.verify).toContain('js/file-system-race');
    for (const other of ['zizmor', 'osv-target', 'trivy-target', 'CVE-2026']) {
      expect(world.verify).not.toContain(other);
    }
  });

  test('only other tools reporting counts as zero CodeQL alerts', async () => {
    world.gh.prAlerts = [alert(8, 'a.yml', 'zizmor', 'zizmor/unpinned-uses')];
    await tick();

    expect(skipReasons()).toEqual(['no_alerts']);
    expectMergedAsBefore();
  });
});

describe('required checks red together with CodeQL', () => {
  test('keeps the failed check names and appends the alert section', async () => {
    world.gh.checks = [{ name: 'Test Backend', bucket: 'fail' }, codeqlRed];
    await tick();

    expectRepaired();
    expect(world.verify).toContain('失敗チェック: Test Backend\n');
    expect(world.verify).toContain('js/file-system-race');
    const meta = JSON.parse(rows('ci_repair')[0].metadata) as { failedChecks: string[] };
    expect(meta.failedChecks).toEqual(['Test Backend']);
  });

  test('unreadable alerts leave the ordinary repair running', async () => {
    world.gh.checks = [{ name: 'Test Backend', bucket: 'fail' }, codeqlRed];
    world.gh.prAlerts = new Error('HTTP 403');
    await tick();

    expectRepaired();
    expect(world.verify).not.toContain('CodeQL のアラート');
    expect(skipReasons()).toEqual(['alerts_unreadable']);
  });
});

describe('boundaries', () => {
  test('a CodeQL check that is not red calls no alert API', async () => {
    world.gh.checks = [green, { name: 'CodeQL', bucket: 'pending' }];
    await tick();

    expect(apiCalls()).toEqual([]);
    expectMergedAsBefore();
  });

  test('an unreadable head is recorded as unknown', async () => {
    world.gh.heads = [''];
    world.gh.prAlerts = [];
    await tick();

    const meta = JSON.parse(rows('auto_merge_codeql_skipped')[0].metadata) as { headSha: string };
    expect(meta.headSha).toBe('unknown');
  });
});
