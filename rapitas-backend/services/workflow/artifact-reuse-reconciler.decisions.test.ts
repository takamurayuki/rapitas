/**
 * artifact-reuse-reconciler.decisions.test
 *
 * Task 1894: a plan checked before a carve-out added a decision must not be
 * fast-forwarded to plan_created; an unchanged decision set still reuses it.
 * Real SQLite, through the reconciler's production entry.
 */
import { afterAll, describe, expect, mock, test } from 'bun:test';
import { installSqliteJuryHarness } from './jury-review-run.sqlite.test-helpers';

const { db, dispose } = installSqliteJuryHarness();
afterAll(dispose);

const realValidator = { ...(await import('./phase-output-validator')) };
mock.module('./phase-output-validator', () => ({
  ...realValidator,
  isReusableArtifact: () => true,
}));
const { hashDecisions, hashText, collectOperatorDecisions } =
  await import('./plan-decision/operator-decisions');
const { reconcileStatusFromExistingArtifacts, predictStatusFromExistingArtifacts } =
  await import('./artifact-reuse-reconciler');
const { decisionsChangedSinceCheck } = await import('./artifact-reuse-decisions');

const { writeWorkflowFile } = await import('./workflow-file-utils');

const PLAN = '# 計画\n\n- 実装する\n';

async function seed(plan: string | null = PLAN) {
  const task = await db.task.create({
    data: {
      title: '使い回し',
      description: '## 決定事項\n- runner が claim する',
      status: 'in-progress',
      workflowStatus: 'research_done',
    },
  });
  await writeWorkflowFile(task.id, 'research', '# 調査\n本文');
  if (plan !== null) await writeWorkflowFile(task.id, 'plan', plan);
  return task.id;
}

/** The row plan-decision-gate writes after judging this plan. */
async function recordCheck(taskId: number, plan = PLAN, decisionsHash?: string) {
  const hash = decisionsHash ?? hashDecisions(await collectOperatorDecisions(taskId));
  await db.workflowTransition.create({
    data: {
      taskId,
      fromStatus: 'plan_created',
      toStatus: 'plan_created',
      actor: 'system',
      cause: 'plan_decision_checked',
      metadata: JSON.stringify({
        result: 'consistent',
        planHash: hashText(plan),
        decisionsHash: hash,
      }),
    },
  });
}
const carveOut = (taskId: number, instruction = '次のファイルはこの計画では扱わず') =>
  db.workflowTransition.create({
    data: {
      taskId,
      fromStatus: 'plan_created',
      toStatus: 'research_done',
      actor: 'system',
      cause: 'plan_growth_carved_out',
      metadata: JSON.stringify({ instruction }),
    },
  });

describe('reuse after the decisions changed', () => {
  test('does not reuse a plan whose decisions changed since its check', async () => {
    const id = await seed();
    await recordCheck(id);
    await carveOut(id);
    expect(await decisionsChangedSinceCheck(id, PLAN)).toBe(true);
    expect(await predictStatusFromExistingArtifacts(id, 'research_done', true)).toBe(
      'research_done',
    );
  });

  test('reconcile at research_done holds back a plan whose decisions changed', async () => {
    const id = await seed();
    await recordCheck(id);
    await carveOut(id);
    expect(await reconcileStatusFromExistingArtifacts(id, 'research_done', true)).toEqual({
      status: 'research_done',
      advanced: false,
    });
    const row = await db.task.findUnique({ where: { id }, select: { workflowStatus: true } });
    expect(row?.workflowStatus).toBe('research_done');
  });

  test('still reuses a plan when the decisions hash is unchanged', async () => {
    const id = await seed();
    await recordCheck(id);
    expect(await decisionsChangedSinceCheck(id, PLAN)).toBe(false);
    expect(await reconcileStatusFromExistingArtifacts(id, 'research_done', true)).toEqual({
      status: 'plan_created',
      advanced: true,
    });
  });

  test('reuses when there is no recorded check', async () => {
    const id = await seed();
    await carveOut(id);
    expect(await decisionsChangedSinceCheck(id, PLAN)).toBe(false);
    expect(await predictStatusFromExistingArtifacts(id, 'research_done', true)).toBe(
      'plan_created',
    );
  });

  test('reuses when the recorded check was for another plan', async () => {
    const id = await seed();
    await recordCheck(id, '# 別の計画\n');
    await carveOut(id);
    expect(await decisionsChangedSinceCheck(id, PLAN)).toBe(false);
  });

  test('orders same-instant rows by id', async () => {
    const id = await seed();
    const at = new Date(9000);
    const row = (decisionsHash: string) =>
      db.workflowTransition.create({
        data: {
          taskId: id,
          fromStatus: 'plan_created',
          toStatus: 'plan_created',
          actor: 'system',
          cause: 'plan_decision_checked',
          createdAt: at,
          metadata: JSON.stringify({ planHash: hashText(PLAN), decisionsHash }),
        },
      });
    await row('stale-older-hash');
    await row(hashDecisions(await collectOperatorDecisions(id)));
    expect(await decisionsChangedSinceCheck(id, PLAN)).toBe(false);
  });

  test('does not reuse when decisions cannot be read', async () => {
    const id = await seed();
    await recordCheck(id);
    const original = db.task.findUnique;
    db.task.findUnique = (() => Promise.reject(new Error('db down'))) as typeof db.task.findUnique;
    try {
      expect(await decisionsChangedSinceCheck(id, PLAN)).toBe(true);
    } finally {
      db.task.findUnique = original;
    }
  });
});
