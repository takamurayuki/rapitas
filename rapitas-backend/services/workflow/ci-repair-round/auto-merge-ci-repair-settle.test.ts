/**
 * Acceptance 2 of task 1747 end to end — a CI-repair round whose cause was
 * outside the code is closed by the real AutoMergeWatcher tick
 * (settleCiRepairRounds → findCandidates → decideTerminalState →
 * canContinueAutoMerge → merge), against the in-memory DB of the test-support
 * module. Run this file on its own: bun's mock.module is process-global.
 */
import { beforeEach, describe, expect, test } from 'bun:test';
import {
  A,
  add,
  causes,
  h,
  mergePullRequest,
  resetHarness,
  settle,
  settledMeta,
  TASK,
  tick,
  V,
} from './auto-merge-ci-repair-settle.test-support';

beforeEach(resetHarness);

describe('CI-repair round settled by the watcher', () => {
  test('T1 plan_approved, required green, develop merged only → settled and merged in one tick', async () => {
    await tick();
    expect(causes()).toContain('ci_repair_settled');
    const settledAt = causes().indexOf('ci_repair_settled');
    expect(causes()[settledAt + 1]).toBe('verify_awaiting_required_merge');
    expect(settledMeta()).toMatchObject({
      prHead: A,
      verifiedHead: V,
      verifiedHeadSource: 'published',
      relation: 'merge_only',
      failedHead: A,
      fromStatus: 'plan_approved',
      required: ['CI:pass'],
      cancelledQueueItemIds: [9],
    });
    expect(h.items[0].status).toBe('cancelled');
    expect(mergePullRequest).toHaveBeenCalledTimes(1);
    expect(h.task).toMatchObject({ status: 'done', workflowStatus: 'completed' });
  });

  test('T2 parked auto_merge_exhausted on the same head (no diff) → park lifted and merged', async () => {
    add('auto_merge_exhausted', 'plan_approved', {
      reason: 'ci repair produced no diff (head unchanged since last bounce)',
      headSha: A,
    });
    // Closed on one pass (as before a restart), merged on the next tick.
    expect(await settle.settleCiRepairRounds()).toEqual([TASK]);
    expect(mergePullRequest).not.toHaveBeenCalled();
    await tick();
    expect(mergePullRequest).toHaveBeenCalledTimes(1);
    expect(h.task.workflowStatus).toBe('completed');
  });

  test('T2b parked "ci failed (repairs exhausted)" on the same head → merged in the same tick', async () => {
    add('auto_merge_exhausted', 'plan_approved', {
      reason: 'ci failed (repairs exhausted)',
      headSha: A,
    });
    await tick();
    expect(mergePullRequest).toHaveBeenCalledTimes(1);
  });

  test('T3 (control) a conflict park is not lifted by the settle', async () => {
    add('auto_merge_exhausted', 'plan_approved', {
      reason: 'conflict unresolved after 2 resolution tasks',
      headSha: A,
    });
    await tick();
    expect(causes()).toContain('ci_repair_settled');
    expect(mergePullRequest).not.toHaveBeenCalled();
  });

  test('T3b (control) without the settle the same-head CI park stays parked', async () => {
    h.task.workflowStatus = 'verify_done';
    add('verify_awaiting_required_merge', 'verify_done'); // round closed some other way
    add('auto_merge_exhausted', 'verify_done', {
      reason: 'ci failed (repairs exhausted)',
      headSha: A,
    });
    await tick();
    expect(causes()).not.toContain('ci_repair_settled');
    expect(mergePullRequest).not.toHaveBeenCalled();
  });

  test('T4 (control) task changes on the head → nothing written, not merged, reason logged once', async () => {
    h.relation = 'task_changes';
    await tick();
    settle.__resetSettleCooldowns();
    await tick();
    expect(causes()).not.toContain('ci_repair_settled');
    expect(causes().filter((c) => c === 'verify_awaiting_required_merge')).toHaveLength(1);
    expect(h.items[0].status).toBe('queued');
    expect(mergePullRequest).not.toHaveBeenCalled();
    expect(h.logs.map((l) => JSON.parse(l.metadata))).toEqual([
      { reason: 'task_changes', prHead: A },
    ]);
  });
});

describe('state and interrupts', () => {
  const settledNothing = () => {
    expect(causes()).not.toContain('ci_repair_settled');
    expect(h.task.workflowStatus).toBe('plan_approved');
    expect(h.items[0].status).toBe('queued');
  };

  test('the repair item was dispatched just before the transaction → rolled back', async () => {
    h.beforeTx = () => Object.assign(h.items[0], { status: 'running' });
    expect(await settle.settleCiRepairRounds()).toEqual([]);
    expect(causes()).not.toContain('ci_repair_settled');
    expect(h.task.workflowStatus).toBe('plan_approved');
  });

  test('an agent started just before the transaction → rolled back (re-counted inside)', async () => {
    h.beforeTx = () => void (h.runningAgents = 1);
    expect(await settle.settleCiRepairRounds()).toEqual([]);
    settledNothing();
  });

  test('the CI park reasons the settle lifts are the ones auto-merge-ci-failure writes', async () => {
    const { readFileSync } = await import('fs');
    const { join } = await import('path');
    const src = readFileSync(join(import.meta.dir, '..', 'auto-merge-ci-failure.ts'), 'utf8');
    expect(src).toContain("'ci repair produced no diff (head unchanged since last bounce)'");
    expect(src).toContain("'ci failed (repairs exhausted)'");
    expect(settle.CI_REPAIR_SETTLED_CAUSE).toBe('ci_repair_settled');
  });

  test('the task changed state just before the transaction (CAS lost) → nothing written', async () => {
    h.beforeTx = () => void (h.task.workflowStatus = 'in_progress');
    expect(await settle.settleCiRepairRounds()).toEqual([]);
    expect(causes()).not.toContain('ci_repair_settled');
    expect(h.items[0].status).toBe('queued');
  });

  test('the PR head moved between the reads and the write → nothing written', async () => {
    h.prHeads = [A, A, 'c'.repeat(40)];
    expect(await settle.settleCiRepairRounds()).toEqual([]);
    settledNothing();
  });

  test('an implementer is running → not settled', async () => {
    h.runningAgents = 1;
    expect(await settle.settleCiRepairRounds()).toEqual([]);
    settledNothing();
  });

  test('a fix pushed after the verified head invalidates it', async () => {
    add('ci_repair_fix_pushed', 'in_progress', { pushedSha: A });
    expect(await settle.settleCiRepairRounds()).toEqual([]);
    settledNothing();
  });

  test('R1 a verify_repair recorded after the pass in the same instant → not settled', async () => {
    const pass = h.rows.find((r) => r.cause === 'verify_passed_awaiting_ci')!;
    add('verify_repair');
    h.rows[h.rows.length - 1].createdAt = new Date(pass.createdAt);
    await tick();
    settledNothing();
    expect(mergePullRequest).not.toHaveBeenCalled();
    expect(JSON.parse(h.logs[0].metadata).reason).toBe('records_invalidated:verify_repair');
  });

  test('no verified record at all → not settled; the auto-commit fallback is used when present', async () => {
    h.rows = h.rows.filter((r) => r.cause !== 'verify_passed_awaiting_ci');
    expect(await settle.settleCiRepairRounds()).toEqual([]);
    settledNothing();
    h.logs.push({
      taskId: TASK,
      action: 'auto_commit_created',
      metadata: JSON.stringify({ hash: V }),
      createdAt: new Date(1_800_000_000_000),
    });
    settle.__resetSettleCooldowns();
    expect(await settle.settleCiRepairRounds()).toEqual([TASK]);
    expect(settledMeta().verifiedHeadSource).toBe('auto_commit');
  });

  test('a second pass after the settle does nothing (round closed)', async () => {
    expect(await settle.settleCiRepairRounds()).toEqual([TASK]);
    settle.__resetSettleCooldowns();
    expect(await settle.settleCiRepairRounds()).toEqual([]);
    expect(causes().filter((c) => c === 'ci_repair_settled')).toHaveLength(1);
  });

  test('blocked and excluded tasks are left alone', async () => {
    h.task.status = 'blocked';
    expect(await settle.settleCiRepairRounds()).toEqual([]);
    h.task.status = 'in-progress';
    h.task.autoRunExcluded = true;
    settle.__resetSettleCooldowns();
    expect(await settle.settleCiRepairRounds()).toEqual([]);
    expect(causes()).not.toContain('ci_repair_settled');
  });
});
