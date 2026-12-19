/**
 * workflow-cli-executor.verify.fixture
 *
 * Module mocks and run helpers for workflow-cli-executor.verify.test.ts.
 * Split from the test file for the file-size limit (task 1669).
 */
import { mock } from 'bun:test';
import {
  spies,
  installWorkflowCliExecutorMocks,
} from '../../tests/helpers/workflow-cli-executor-mock-state';
import type { RoleTransition, WorkflowAdvanceResult } from './workflow-types';

export type RepairResult = {
  bounced: boolean;
  newStatus?: string;
  attempt?: number;
  stale?: boolean;
  cutoffRecorded?: boolean;
};

// task 705: this file is the only workflow-cli-executor split suite that
// exercises the verify phase's hardFail branch, which now dynamically
// imports verify-self-repair. Mocked locally (not in the shared barrel —
// no other split file reaches this module) so hardFail tests control the
// repair outcome instead of hitting the real Prisma calls against the
// shared prismaMock (which has no workflowTransition/userSettings fields).
export const hasFreshVerifyRejectionImpl: { current: (taskId: number) => Promise<boolean> } = {
  current: async () => false,
};
export const attemptVerifyRepairImpl: {
  current: (
    taskId: number,
    currentStatus: string | null,
    reason: string,
    verifyContent: string,
  ) => Promise<RepairResult>;
} = { current: async () => ({ bounced: false }) };
export const mockHasFreshVerifyRejection = mock((taskId: number) =>
  hasFreshVerifyRejectionImpl.current(taskId),
);
export const mockAttemptVerifyRepair = mock(
  (taskId: number, currentStatus: string | null, reason: string, verifyContent: string) =>
    attemptVerifyRepairImpl.current(taskId, currentStatus, reason, verifyContent),
);
// Without a mock the diff decides (#2056); these tasks change no screen file.
mock.module('./screen-mock/screen-diff-check', () => ({
  checkScreenDiff: async () => ({ kind: 'none' }),
}));

mock.module('./verify-self-repair', () => ({
  hasFreshVerifyRejection: mockHasFreshVerifyRejection,
  attemptVerifyRepair: mockAttemptVerifyRepair,
}));

installWorkflowCliExecutorMocks();
export const { executeCLIAgent } = await import('./workflow-cli-executor');

export const advanceWorkflow = (): Promise<WorkflowAdvanceResult> =>
  Promise.resolve({ success: true, role: 'implementer', status: 'verify_done' });
export const getOrCreateDevConfig = (): Promise<{ id: number }> => Promise.resolve({ id: 42 });
export const task = { title: 'Verify the thing', description: 'desc' };
export const agentConfig = { id: 1, agentType: 'claude-code', name: 'Agent', modelId: null };

export function verifyTransition(): RoleTransition {
  return { role: 'verifier', outputFile: 'verify', nextStatus: 'completed' };
}

export async function run(): Promise<WorkflowAdvanceResult> {
  return executeCLIAgent(
    1,
    task,
    agentConfig,
    'system prompt',
    'context',
    verifyTransition(),
    'ja',
    advanceWorkflow,
    getOrCreateDevConfig,
  );
}

export function taskUpdateCalls(): Array<{ data: Record<string, unknown> }> {
  const calls = spies.taskUpdate.mock.calls as unknown as Array<
    [{ data: Record<string, unknown> }]
  >;
  return calls.map((c) => c[0]);
}

/** The reason the durable hold was asked to record. */
export function durableReason(): Record<string, unknown> {
  const calls = spies.writeBlockedStatusDurable.mock.calls as unknown as Array<
    [{ reason: Record<string, unknown> }]
  >;
  return calls[0][0].reason;
}

export function recordedCauses(): string[] {
  const calls = spies.recordTransition.mock.calls as unknown as Array<[{ cause: string }]>;
  return calls.map((c) => c[0].cause);
}
