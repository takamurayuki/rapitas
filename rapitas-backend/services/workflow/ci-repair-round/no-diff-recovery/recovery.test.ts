/**
 * no-diff recovery tests (task 1659) — update vs. re-run, the per-head and
 * per-task limits, the cases that keep the previous behaviour, and recovery
 * from a restart between the reservation and the hold.
 */
import { describe, expect, test } from 'bun:test';
import { recoverCiNoDiff, resumeRecoveryHold } from './recovery';
import {
  HEAD,
  NEW_HEAD,
  addRow,
  link,
  makeWorld,
  worldDeps,
  type World,
} from './recovery.test-support';

const causes = (w: World) => w.rows.map((r) => r.cause);
const run = (w: World) => recoverCiNoDiff(1, worldDeps(w));

/** Start the next CI-repair round at the current PR head. */
function nextRound(w: World): void {
  w.task = { status: 'in-progress', workflowStatus: 'in_progress' };
  w.run = { headSha: w.prHead, status: 'completed' };
  addRow(w, 'ci_repair', { headSha: w.prHead });
}

describe('recoverCiNoDiff', () => {
  test('up-to-date base: re-runs the failed job once and holds for the merge', async () => {
    const w = makeWorld();
    expect(await run(w)).toEqual({ recovered: true, action: 'rerun' });
    expect(w.reruns).toEqual(['900']);
    expect(w.updates).toBe(0);
    expect(causes(w).slice(-2)).toEqual(['ci_no_diff_rerun', 'verify_awaiting_required_merge']);
    expect(JSON.parse(w.rows.at(-2)!.metadata!)).toMatchObject({
      headSha: HEAD,
      failedChecks: ['Test Backend'],
      repairFailedChecks: ['Test Backend'],
      runIds: ['900'],
      jobIds: ['1'],
      behindBy: 0,
    });
    expect(w.task).toEqual({ status: 'in-progress', workflowStatus: 'verify_done' });
  });

  test('head one commit behind: updates the PR once and does not re-run', async () => {
    const w = makeWorld({ behindBy: 1 });
    expect(await run(w)).toEqual({ recovered: true, action: 'update' });
    expect(w.updates).toBe(1);
    expect(w.reruns).toEqual([]);
    expect(causes(w)).toContain('ci_no_diff_update_branch');
    expect(JSON.parse(w.rows.at(-2)!.metadata!)).toMatchObject({ headSha: HEAD, runIds: ['900'] });
  });

  test('the same head is not acted on twice; a new head is', async () => {
    const w = makeWorld();
    await run(w);
    nextRound(w);
    expect((await run(w)).recovered).toBe(false);
    expect(w.reruns).toHaveLength(1);

    w.prHead = NEW_HEAD;
    nextRound(w);
    expect((await run(w)).recovered).toBe(true);
    expect(w.reruns).toHaveLength(2);
  });

  test('stops after three recoveries per task', async () => {
    const w = makeWorld();
    for (const [i, behindBy] of [0, 2, 0].entries()) {
      w.prHead = String(i + 1).repeat(40);
      w.behindBy = behindBy;
      nextRound(w);
      expect((await run(w)).recovered).toBe(true);
    }
    w.prHead = '4'.repeat(40);
    nextRound(w);
    expect(await run(w)).toEqual({ recovered: false, reason: 'task cap' });
    w.behindBy = 3;
    expect((await run(w)).recovered).toBe(false);
    expect(w.reruns.length + w.updates).toBe(3);
  });

  test.each([
    ['rerun', 'auto_merge_env_failure_rerun', 0],
    ['update', 'auto_merge_update_branch_attempted', 1],
  ])('an earlier %s of the watcher spends the head', async (_n, cause, behindBy) => {
    const w = makeWorld({ behindBy });
    addRow(w, cause, { headSha: HEAD });
    expect((await run(w)).recovered).toBe(false);
    expect(w.reruns).toEqual([]);
    expect(w.updates).toBe(0);
  });

  test.each<[string, Partial<World>]>([
    ['uncommitted changes', { changes: [' M a.ts'] }],
    ['a new local commit', { ahead: '1' }],
    ['unreadable commit count', { ahead: '' }],
    ['another branch checked out', { branch: 'develop' }],
    ['unreadable checks', { checks: null }],
    ['no failed blocking check', { checks: [] }],
    ['a failed check without a job URL', { checks: [{ name: 'CodeQL', bucket: 'fail' }] }],
    ['unreadable base comparison', { behindBy: null }],
    ['an unfinished run', { run: { headSha: HEAD, status: 'in_progress' } }],
    ['a run of another head', { run: { headSha: NEW_HEAD, status: 'completed' } }],
    ['unreadable history', { historyFails: true }],
    ['a stop on record', { cancelled: [true] }],
    ['a stop landing before gh', { cancelled: [false, true] }],
    ['a reservation that did not land', { dropRecords: true }],
    ['a blocked task', { task: { status: 'blocked', workflowStatus: 'in_progress' } }],
  ])('does nothing on %s', async (_name, over) => {
    const w = makeWorld(over);
    expect((await run(w)).recovered).toBe(false);
    expect(w.reruns).toEqual([]);
    expect(w.updates).toBe(0);
  });

  test('a PR head that is not the failed one (pushed since) is a diff', async () => {
    const w = makeWorld();
    w.prHead = NEW_HEAD;
    expect((await run(w)).recovered).toBe(false);
    expect(w.reruns).toEqual([]);
  });

  test('outside a round nothing is read from GitHub', async () => {
    const w = makeWorld();
    w.rows = [];
    expect((await run(w)).reason).toBe('not in a CI-repair round');
  });

  test('a re-run of a matrix run covers one run id and both jobs', async () => {
    const w = makeWorld({
      checks: [
        { name: 'A', bucket: 'fail', link: link(900, 1) },
        { name: 'B', bucket: 'fail', link: link(900, 2) },
      ],
    });
    await run(w);
    expect(w.reruns).toEqual(['900']);
  });

  test('gh refusing records the failure and keeps the previous behaviour', async () => {
    const w = makeWorld({ ghAccepts: false });
    expect((await run(w)).recovered).toBe(false);
    expect(causes(w).slice(-2)).toEqual(['ci_no_diff_rerun', 'ci_no_diff_recovery_failed']);
    expect(w.task.workflowStatus).toBe('in_progress');
    expect(await resumeRecoveryHold(1, worldDeps(w))).toBe(false);
  });

  test('a lost hold CAS reports not recovered', async () => {
    const w = makeWorld({ holdAccepts: false });
    expect(await run(w)).toEqual({ recovered: false, reason: 'hold refused' });
  });

  test('a restart between the reservation and the hold only finishes the hold', async () => {
    const w = makeWorld();
    addRow(w, 'ci_no_diff_rerun', { headSha: HEAD, attemptId: 'x' });
    expect(await run(w)).toEqual({ recovered: true, action: 'hold_only' });
    expect(w.reruns).toEqual([]);
    expect(causes(w).at(-1)).toBe('verify_awaiting_required_merge');
  });

  test('two concurrent calls run gh once', async () => {
    const w = makeWorld();
    const deps = worldDeps(w);
    await Promise.all([recoverCiNoDiff(1, deps), recoverCiNoDiff(1, deps)]);
    expect(w.reruns).toEqual(['900']);
  });

  test('a crashing dependency never throws', async () => {
    const deps = { ...worldDeps(makeWorld()), readRound: () => Promise.reject(new Error('db')) };
    expect(await recoverCiNoDiff(1, deps)).toEqual({ recovered: false, reason: 'error' });
  });
});

describe('resumeRecoveryHold', () => {
  test('re-asserts the hold after another transition, so it is the latest again', async () => {
    const w = makeWorld();
    await run(w);
    addRow(w, 'self_check_note');
    expect(await resumeRecoveryHold(1, worldDeps(w))).toBe(true);
    expect(causes(w).at(-1)).toBe('verify_awaiting_required_merge');
  });

  test('does not re-hold a PR the watcher has since parked', async () => {
    const w = makeWorld();
    await run(w);
    addRow(w, 'auto_merge_exhausted');
    expect(await resumeRecoveryHold(1, worldDeps(w))).toBe(false);
  });
});
