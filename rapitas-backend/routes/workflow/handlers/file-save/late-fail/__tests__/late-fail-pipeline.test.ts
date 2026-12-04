/**
 * late-fail-pipeline.test
 *
 * Task 1663: when a late failure bounces the task while the passing report is
 * still being published, the running pipeline writes nothing more about it.
 */
import { describe, expect, mock, test } from 'bun:test';
import { countCause, createVerifiedTask, db, readTask } from './late-fail.fixture';

let duringPublication: () => Promise<unknown> = async () => {};
let published: Record<string, unknown> = {};
mock.module('../../../../workflow-auto-commit', () => ({
  performAutoCommitAndPR: async () => {
    await duringPublication();
    return published;
  },
  isNoChangeCompletion: () => false,
}));
mock.module('../../../../../../services/workflow/requirement-replan-commit', () => ({
  assertReviewedTaskCurrent: async () => {},
  completeReviewedTask: async () => ({ committed: false, reason: 'unused' }),
}));

const { runVerifyCommitPrPipeline } = await import('../../verify-commit-pr-pipeline');

const run = (taskId: number) =>
  runVerifyCommitPrPipeline({
    completionReceipt: { taskId } as never,
    taskId,
    savedContent: 'verify',
    preferredBaseBranchForVerify: null,
  });

const bounce = (taskId: number, workflowStatus: string) => () =>
  db.task.update({ where: { id: taskId }, data: { workflowStatus } });

const noPr = {
  requested: { autoCreatePR: true },
  autoPRResult: { success: false, error: 'no pr' },
};
const prCreated = {
  requested: { autoCommit: true, autoCreatePR: true, autoMergePR: true },
  autoPRResult: { success: true, prNumber: 3 },
};

describe('publication of a report that was bounced meanwhile', () => {
  for (const status of ['plan_approved', 'research_done']) {
    test(`does not block the ${status} task for a missing PR`, async () => {
      const task = await createVerifiedTask();
      duringPublication = bounce(task.id, status);
      published = noPr;

      const outcome = await run(task.id);

      expect(outcome.taskMarkedDone).toBe(false);
      expect((await readTask(task.id)).status).toBe('in-progress');
      expect(await countCause(task.id, 'verify_pr_not_created')).toBe(0);
    });
  }

  test('does not record a CI wait', async () => {
    const task = await createVerifiedTask();
    duringPublication = bounce(task.id, 'plan_approved');
    published = prCreated;

    await run(task.id);

    expect(await countCause(task.id, 'verify_passed_awaiting_ci')).toBe(0);
  });

  test('control: an unbounced task still records the CI wait', async () => {
    const task = await createVerifiedTask();
    duringPublication = async () => {};
    published = prCreated;

    await run(task.id);

    expect(await countCause(task.id, 'verify_passed_awaiting_ci')).toBe(1);
  });
});
