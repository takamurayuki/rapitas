/**
 * entry-point-check.wiring.test
 *
 * Task 1898's shape through the CLI path that receives the implementer's success
 * (runPostProcessing). Only the DB, getDiff, the runner resume and the test file
 * on disk are replaced; the check itself is the real one.
 *
 * Run this file on its own: bun's mock.module is process-global.
 */
import { beforeEach, expect, mock, test } from 'bun:test';
import {
  ENTRY_TEST,
  PART_ONLY_TEST,
  TEST_PATH,
  createFakeDb,
  makeWorktree,
} from './entry-point-check.fixtures';

const db = createFakeDb();
const prisma = {
  ...db.prisma,
  workflowQueueItem: { findFirst: async () => null },
};
const silent = () => ({ info() {}, warn() {}, error() {}, debug() {} });
mock.module('../../../config/logger', () => ({ createLogger: silent }));
mock.module('../../../config', () => ({ prisma }));
mock.module('../../../config/database', () => ({
  prisma,
  ensureDatabaseConnection: async () => {},
}));
mock.module('../workflow-file-utils', () => ({
  cleanupRootWorkflowFiles: async () => {},
  readWorkflowFile: async () => db.state.plan,
}));
mock.module('../../agents/orchestrator/git-operations/core/diff-structured', () => ({
  getDiff: async () => [{ filename: TEST_PATH, status: 'modified' }],
  resolveBaseRef: async () => null,
}));
const resumed: number[] = [];
mock.module('../verify-self-repair-resume', () => ({
  ensureRunnerResumes: async (taskId: number) => {
    resumed.push(taskId);
  },
  resolveRepairCaller: () => 'unknown',
}));

const { runPostProcessing } = await import('../workflow-cli-executor-postprocess');

const advances: number[] = [];
const publications: number[] = [];
const run = () =>
  runPostProcessing({
    taskId: 1898,
    transition: { role: 'implementer' } as never,
    session: { id: 1 },
    language: 'ja',
    effectiveSuccess: true,
    phaseStatus: 'in_progress',
    isInvestigationPhase: false,
    advanceWorkflow: async (taskId) => {
      advances.push(taskId);
      return { success: true } as never;
    },
    selfCheckHandoff: async () => 'proceed',
    publishCiRepairFix: async (taskId) => {
      publications.push(taskId);
      return true;
    },
  });

beforeEach(() => {
  db.state.status = 'in_progress';
  db.state.transitions.length = 0;
  advances.length = 0;
  publications.length = 0;
  resumed.length = 0;
});

test('後処理は欠けた行があれば検証役を起こさない', async () => {
  db.state.worktree = makeWorktree(PART_ONLY_TEST);

  await run();
  await Bun.sleep(1100);

  expect(advances).toEqual([]);
  expect(publications).toEqual([]);
  expect(db.state.status).toBe('plan_approved');
  expect(resumed).toEqual([1898]);
  expect(db.state.transitions.map((t) => t.cause)).toEqual(['entry_point_hold']);
  const { rows } = JSON.parse(db.state.transitions[0]!.metadata!);
  expect(rows).toHaveLength(1);
  expect(rows[0].entry).toContain('buildFullInstruction');
});

test('入口を通すテストがあれば検証役へ進む', async () => {
  db.state.worktree = makeWorktree(ENTRY_TEST);

  await run();
  await Bun.sleep(1100);

  expect(advances).toEqual([1898]);
  expect(publications).toEqual([1898]);
  expect(db.state.status).toBe('in_progress');
  expect(db.state.transitions).toEqual([]);
});
