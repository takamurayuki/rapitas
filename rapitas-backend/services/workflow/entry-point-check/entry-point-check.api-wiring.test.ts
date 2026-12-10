/**
 * entry-point-check.api-wiring.test
 *
 * Task 1898's shape through the API path that receives the implementer's success
 * (executeAPIAgent): the verifier must not be scheduled.
 *
 * Run this file on its own: bun's mock.module is process-global.
 */
import { beforeEach, expect, mock, test } from 'bun:test';
import {
  mockAdvanceWorkflow,
  mockSessionFindFirst,
  resetMocks,
  run,
} from '../../../tests/helpers/workflow-api-executor-fixtures';
import {
  ENTRY_TEST,
  PART_ONLY_TEST,
  TEST_PATH,
  createFakeDb,
  makeWorktree,
} from './entry-point-check.fixtures';

const db = createFakeDb();
// The executor's own tables come from the shared fixtures; add the check's.
const { prisma } = (await import('../../../config')) as unknown as {
  prisma: Record<string, object>;
};
const { task, workflowFile, workflowTransition, agentExecutionConfig, timelineEvent } = db.prisma;
Object.assign(prisma, { workflowFile, workflowTransition, agentExecutionConfig, timelineEvent });
Object.assign(prisma.task!, task);
Object.assign(prisma, { $transaction: db.prisma.$transaction });
mock.module('../../../config/database', () => ({
  prisma,
  ensureDatabaseConnection: async () => {},
}));
mock.module('../../agents/orchestrator/git-operations/core/diff-structured', () => ({
  getDiff: async () => [{ filename: TEST_PATH, status: 'modified' }],
  resolveBaseRef: async () => null,
}));
mock.module('../verify-self-repair-resume', () => ({
  ensureRunnerResumes: async () => {},
  resolveRepairCaller: () => 'unknown',
}));

const implement = () =>
  run({ transition: { role: 'implementer', outputFile: null, nextStatus: 'in_progress' } });

beforeEach(() => {
  resetMocks();
  db.state.status = 'in_progress';
  db.state.transitions.length = 0;
});

const worktreeWith = (content: string) =>
  mockSessionFindFirst.mockResolvedValue({
    worktreePath: makeWorktree(content),
    branchName: null,
  });

test('API 実行も欠けた行があれば検証役を予約しない', async () => {
  worktreeWith(PART_ONLY_TEST);

  const result = await implement();
  await Bun.sleep(1100);

  expect(mockAdvanceWorkflow).not.toHaveBeenCalled();
  expect(result.status).toBe('plan_approved');
  expect(db.state.transitions.map((t) => t.cause)).toEqual(['entry_point_hold']);
});

test('入口を通すテストがあれば API 実行は検証役を予約する', async () => {
  worktreeWith(ENTRY_TEST);

  const result = await implement();
  await Bun.sleep(1100);

  expect(mockAdvanceWorkflow).toHaveBeenCalledTimes(1);
  expect(result.status).toBe('in_progress');
});
