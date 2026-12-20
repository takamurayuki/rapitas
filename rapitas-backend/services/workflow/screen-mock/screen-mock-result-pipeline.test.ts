/**
 * screen-mock-result-pipeline.test
 *
 * The production entry of the result question (#1919): runVerifyCommitPrPipeline asks the
 * person before it makes the PR, holds the task when no screenshot was taken, and goes on
 * to the PR for a task that changes no screen.
 */
import { describe, it, expect, mock, beforeEach, afterEach } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createResultDb } from './screen-mock-result.test-helpers';

const noopLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
let db = createResultDb();
const realConfig = await import('../../../config');
mock.module('../../../config', () => ({
  ...realConfig,
  prisma: new Proxy({}, { get: (_t, key) => db.prisma[key as keyof typeof db.prisma] }),
  createLogger: () => noopLogger,
}));
mock.module('../../../config/logger', () => ({ createLogger: () => noopLogger }));
// NOTE: Real modules are spread under the overrides — bun replaces a mocked module whole, and
// the pipeline's other importers need the exports this file does not touch.
const realFiles = await import('../workflow-file-utils');
mock.module('../workflow-file-utils', () => ({ ...realFiles, writeWorkflowFile: async () => '' }));
const createNotification = mock(async (_p: unknown) => ({}));
const realNotifications = await import('../../communication/notification-service');
mock.module('../../communication/notification-service', () => ({
  ...realNotifications,
  createNotification,
  notifyIntakeQuestionPending: async () => ({}),
}));
const commitAndPr = mock(async (..._a: unknown[]) => {
  throw new Error('stop after the call');
});
const realAutoCommit = await import('../../../routes/workflow/workflow-auto-commit');
mock.module('../../../routes/workflow/workflow-auto-commit', () => ({
  ...realAutoCommit,
  performAutoCommitAndPR: commitAndPr,
  isNoChangeCompletion: () => false,
}));
const realReplan = await import('../requirement-replan-commit');
mock.module('../requirement-replan-commit', () => ({
  ...realReplan,
  assertReviewedTaskCurrent: async () => undefined,
}));

// Without a mock the diff decides (#2056).
let screenFiles: string[] = [];
mock.module('./screen-diff-check', () => ({
  checkScreenDiff: async () =>
    screenFiles.length > 0 ? { kind: 'screen', files: screenFiles } : { kind: 'none' },
}));

const { runVerifyCommitPrPipeline } =
  await import('../../../routes/workflow/handlers/file-save/verify-commit-pr-pipeline');

const receipt = { taskId: 1919, executionId: null, evaluatedUpdatedAt: new Date(1), review: {} };
const run = () =>
  runVerifyCommitPrPipeline({
    completionReceipt: receipt as never,
    taskId: 1919,
    savedContent: '# verify',
    preferredBaseBranchForVerify: null,
  });

let dir: string;
beforeEach(() => {
  db = createResultDb();
  screenFiles = [];
  dir = mkdtempSync(join(tmpdir(), 'screen-result-pipe-'));
  db.state.worktreePath = dir;
  commitAndPr.mockClear();
  createNotification.mockClear();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('runVerifyCommitPrPipeline — result question', () => {
  it('runVerifyCommitPrPipeline asks the result question and does not create the PR', async () => {
    mkdirSync(join(dir, '.wf-screens'));
    // The PNG signature: only an image the window serves raises the question.
    writeFileSync(join(dir, '.wf-screens', 'result.png'), Buffer.from('iVBORw0KGgo=', 'base64'));
    const out = await run();
    expect(out.newStatus).toBe('awaiting_question');
    expect(out.taskMarkedDone).toBe(false);
    expect(commitAndPr).not.toHaveBeenCalled();
    expect(db.rows.filter((r) => r.cause === 'screen_result_question')).toHaveLength(1);
  });

  it('does not complete or make a PR when the screenshot is missing, and tells the person', async () => {
    const out = await run();
    expect(out.taskMarkedDone).toBe(false);
    expect(out.newStatus).toBe('verify_done');
    expect(commitAndPr).not.toHaveBeenCalled();
    expect(db.rows.filter((r) => r.cause === 'screen_result_capture_missing')).toHaveLength(1);
    expect(createNotification).toHaveBeenCalledTimes(1);
  });

  it('runVerifyCommitPrPipeline holds a no-mock screen diff without an image and makes no PR', async () => {
    db = createResultDb({ chosenMock: false });
    db.state.worktreePath = dir;
    screenFiles = ['src/A.tsx'];
    const out = await run();
    expect(out.taskMarkedDone).toBe(false);
    expect(out.newStatus).toBe('verify_done');
    expect(commitAndPr).not.toHaveBeenCalled();
    expect(db.rows.map((r) => r.cause)).toEqual(['screen_result_capture_missing']);
    expect(createNotification).toHaveBeenCalledTimes(1);
  });

  it('goes on to the PR when no mock was chosen and no screen file changed', async () => {
    db = createResultDb({ chosenMock: false });
    await run().catch(() => undefined);
    expect(commitAndPr).toHaveBeenCalledTimes(1);
    expect(db.rows).toHaveLength(0);
  });
});
