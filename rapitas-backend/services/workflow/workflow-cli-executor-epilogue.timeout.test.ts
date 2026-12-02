/**
 * workflow-cli-executor-epilogue.timeout.test
 *
 * A timed-out run that saved no artifact must keep the timeout message, otherwise the
 * repeat halt (task 1715) cannot see a verifier/planner/researcher timeout. Not
 * responsible for the artifact harvest or the gates, which are stubbed.
 */
import { describe, expect, mock, test } from 'bun:test';

const logger = await import('../../config/logger');
mock.module('../../config', () => ({ ...logger, prisma: {} }));
mock.module('../task/task-resolver', () => ({
  resolveTaskWorkflowState: async () => ({ workflowStatus: 'in_progress' }),
}));
mock.module('./requirement-replan-guard', () => ({
  requirementReplannedSince: async () => false,
}));
mock.module('./workflow-cli-executor-epilogue-artifact', () => ({
  harvestInvestigationOutput: async () => null,
  loadPhaseArtifact: async () => null,
  validatePhaseArtifact: async () => ({}),
}));

const { runPhaseEpilogue } = await import('./workflow-cli-executor-epilogue');
const { isWallClockTimeoutError } = await import('./wall-clock-streak');

const run = (errorMessage: string) =>
  runPhaseEpilogue({
    taskId: 1,
    transition: { role: 'verifier', outputFile: 'verify', nextStatus: 'completed' },
    session: { id: 1 },
    result: { success: false, output: '', errorMessage },
    resolvedWorktreePath: null,
    language: 'ja',
    phaseStartedAt: new Date(),
  });

const NOT_SAVED =
  'verify.md was not saved. ' +
  'The workflow phase cannot be completed until the required file is written via the workflow API.';

describe('epilogue keeps a timeout visible when the artifact is missing', () => {
  for (const timeout of [
    'Execution exceeded its wall-clock timeout; partial work was preserved.',
    'Execution timed out (no output for 900s)',
  ]) {
    test(timeout, async () => {
      const { phaseError } = await run(timeout);
      expect(phaseError).toBe(`${timeout} ${NOT_SAVED}`);
      expect(isWallClockTimeoutError(phaseError)).toBe(true);
    });
  }

  test('any other failure keeps the message unchanged', async () => {
    const { phaseError } = await run('Command failed');
    expect(phaseError).toBe(NOT_SAVED);
    expect(isWallClockTimeoutError(phaseError)).toBe(false);
  });
});
