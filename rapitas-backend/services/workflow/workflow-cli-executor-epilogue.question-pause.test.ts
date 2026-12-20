/**
 * workflow-cli-executor-epilogue.question-pause.test
 *
 * An implementer that saved a question must report awaiting_question and must not
 * start the verification side (task 2015). The implementer status writer runs for
 * real against a recording prisma stub; artifacts and handoffs are stubbed.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { createPrismaMock, databaseModuleFactory } from '../../tests/helpers/mock-database';

let workflowStatus = 'in_progress';
const taskUpdate = mock(async () => ({}));
const logger = await import('../../config/logger');
mock.module('../../config', () => ({
  ...logger,
  prisma: {
    task: { update: taskUpdate, updateMany: taskUpdate },
    workflowQueueItem: { findFirst: async () => ({ id: 1 }) },
  },
}));
// Nothing here may reach the real database through a transitive import.
mock.module('../../config/database', () => databaseModuleFactory(createPrismaMock({})));
const taskResolver = await import('../task/task-resolver');
mock.module('../task/task-resolver', () => ({
  ...taskResolver,
  resolveTaskWorkflowState: async () => ({ workflowStatus }),
}));
mock.module('./requirement-replan-guard', () => ({
  requirementReplannedSince: async () => false,
}));
mock.module('./workflow-cli-executor-epilogue-artifact', () => ({
  harvestInvestigationOutput: async () => null,
  loadPhaseArtifact: async () => null,
  validatePhaseArtifact: async () => ({}),
}));
const entryPoint = mock(async () => 'proceed' as const);
mock.module('./implementer-handoff/handoff-defaults', () => ({
  entryPointHandoffDefault: entryPoint,
  publishCiRepairFixDefault: async () => true,
  selfCheckFailClosedDefault: async () => {},
  selfCheckHandoffDefault: async () => 'proceed' as const,
}));

const { runPhaseEpilogue } = await import('./workflow-cli-executor-epilogue');
const { runPostProcessing } = await import('./workflow-cli-executor-postprocess');

const transition = {
  role: 'implementer' as const,
  outputFile: null,
  nextStatus: 'in_progress' as const,
};

const epilogue = (success: boolean) =>
  runPhaseEpilogue({
    taskId: 1,
    transition,
    session: { id: 1 },
    result: { success, output: '', errorMessage: success ? undefined : 'Command failed' },
    resolvedWorktreePath: null,
    language: 'ja',
    phaseStartedAt: new Date(),
  });

/** Feed the epilogue's own result into post-processing, as the executor does. */
async function postProcess() {
  const { effectiveSuccess, phaseStatus } = await epilogue(true);
  const selfCheckHandoff = mock(async () => 'proceed' as const);
  const publishCiRepairFix = mock(async () => true);
  await runPostProcessing({
    taskId: 1,
    transition,
    session: { id: 1 },
    language: 'ja',
    effectiveSuccess,
    phaseStatus,
    isInvestigationPhase: false,
    advanceWorkflow: async () => {
      throw new Error('not expected: the runner owns the queue item');
    },
    selfCheckHandoff,
    publishCiRepairFix,
  });
  return { selfCheckHandoff, publishCiRepairFix };
}

describe('implementer question pause', () => {
  beforeEach(() => {
    workflowStatus = 'in_progress';
    entryPoint.mockClear();
    taskUpdate.mockClear();
  });

  test('質問停止の実装段階は awaiting_question を返す', async () => {
    workflowStatus = 'awaiting_question';
    expect(await epilogue(true)).toEqual({
      effectiveSuccess: true,
      phaseStatus: 'awaiting_question',
      phaseError: undefined,
    });
    // The real status writer must leave the question pause in place.
    expect(taskUpdate).not.toHaveBeenCalled();
  });

  test('質問停止の実装段階は検証側の処理を始めない', async () => {
    workflowStatus = 'awaiting_question';
    const { selfCheckHandoff, publishCiRepairFix } = await postProcess();
    expect(selfCheckHandoff).not.toHaveBeenCalled();
    expect(publishCiRepairFix).not.toHaveBeenCalled();
    expect(entryPoint).not.toHaveBeenCalled();
  });

  test('失敗した実行は質問停止に読み替えない', async () => {
    workflowStatus = 'awaiting_question';
    expect(await epilogue(false)).toEqual({
      effectiveSuccess: false,
      phaseStatus: 'in_progress',
      phaseError: 'Command failed',
    });
  });

  test('通常の実装完了は従来どおり引き継ぐ', async () => {
    const { selfCheckHandoff, publishCiRepairFix } = await postProcess();
    expect(selfCheckHandoff).toHaveBeenCalledWith(1);
    expect(publishCiRepairFix).toHaveBeenCalledWith(1);
  });
});
