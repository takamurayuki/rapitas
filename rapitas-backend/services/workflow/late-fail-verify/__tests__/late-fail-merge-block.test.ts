/**
 * late-fail-merge-block.test
 *
 * Task 1663: a recorded late verification failure stops the auto-merge watcher
 * and every automatic completion until a later passing review is admitted.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '../../../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../../../src/generated/sqlite-init-sql';

const dir = mkdtempSync(join(tmpdir(), 'rapitas-late-fail-merge-'));
const dbPath = join(dir, 'test.db');
const init = new Database(dbPath);
init.exec(SQLITE_INIT_SQL);
init.close();
const db = new PrismaClient({ datasources: { db: { url: `file:${dbPath}` } } });

const LATE_FAIL = 'late_fail_verify_admitted';
let lateFailUnreadable = false;
// Only the late-failure lookup can be made to fail; everything else is the real database.
const prisma = new Proxy(db, {
  get(target, key) {
    if (key !== 'workflowTransition') return Reflect.get(target, key);
    return new Proxy(target.workflowTransition, {
      get(model, op) {
        if (op !== 'findFirst') return Reflect.get(model, op);
        return (args: { where?: { cause?: unknown } }) => {
          if (lateFailUnreadable && args.where?.cause === LATE_FAIL)
            return Promise.reject(new Error('db unavailable'));
          return model.findFirst(args as never);
        };
      },
    });
  },
});

const logger = { info() {}, debug() {}, warn() {}, error() {}, fatal() {} };
// The completion's outcome evaluation is out of scope here; keep the real one off.
mock.module('../../completion-outcome', () => ({ recordCompletionOutcome: async () => {} }));
mock.module('../../../../config/database', () => ({ prisma }));
mock.module('../../../../config/logger', () => ({
  logger,
  createLogger: () => logger,
  getBackendLogFilePath: () => '/tmp/backend.log',
}));
const config = await import('../../../../config');
mock.module('../../../../config', () => ({ ...config, prisma, createLogger: () => logger }));

let beforeProceed: () => Promise<unknown> = async () => {};
const merged = mock(() => {});
const mergePullRequest = mock(
  async (
    _cwd: string,
    _pr: number,
    _threshold: number,
    _base: string,
    canProceed: () => Promise<boolean>,
  ) => {
    await beforeProceed();
    if (!(await canProceed())) return { success: false, error: 'withheld' };
    merged();
    return { success: true, mergeStrategy: 'squash' };
  },
);
mock.module('../../../agents/orchestrator/git-operations/pr/branch-pr-ops', () => ({
  mergePullRequest,
}));
mock.module('../../auto-merge-notify', () => ({ notify: async () => {} }));

const { handleGreenPr } = await import('../../auto-merge-steps/merge-step');
const { canContinueAutoMerge } = await import('../../auto-merge-task-guard');
const { completeTaskRow } = await import('../../auto-merge-completion');
const { verifierConfirmedForCompletion } = await import('../../verifier-completion-check');
const { publicationAborted } = await import('../../publication-cancellation-guard');
const { hasFreshVerifyRejection } = await import('../../verify-tamper-verdict');

afterAll(async () => {
  await db.$disconnect();
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  lateFailUnreadable = false;
  beforeProceed = async () => {};
  mergePullRequest.mockClear();
  merged.mockClear();
});

const heldTask = () =>
  db.task.create({
    data: { title: 'A', status: 'in-progress', workflowStatus: 'verify_done' },
  });

const record = (taskId: number, cause: string, createdAt = new Date()) =>
  db.workflowTransition.create({
    data: { taskId, toStatus: 'verify_done', actor: 'verifier', cause, createdAt },
  });

const candidate = (taskId: number) =>
  ({ taskId, prNumber: 7, cwd: '.', threshold: 0, baseBranch: 'develop', mode: 'merge' }) as never;

const green = (taskId: number) => handleGreenPr(candidate(taskId), async () => true);

describe('the auto-merge watcher and a late verification failure', () => {
  test('control: without a failure the green PR is merged', async () => {
    const task = await heldTask();
    await green(task.id);
    expect(merged).toHaveBeenCalledTimes(1);
  });

  test('a recorded failure: mergePullRequest is never called', async () => {
    const task = await heldTask();
    await record(task.id, LATE_FAIL);

    await green(task.id);

    expect(mergePullRequest).not.toHaveBeenCalled();
    expect((await db.task.findUniqueOrThrow({ where: { id: task.id } })).workflowStatus).toBe(
      'verify_done',
    );
  });

  test('a failure landing just before the merge stops it', async () => {
    const task = await heldTask();
    beforeProceed = () => record(task.id, LATE_FAIL);

    await green(task.id);

    expect(mergePullRequest).toHaveBeenCalledTimes(1);
    expect(merged).not.toHaveBeenCalled();
  });

  test('every completion and publication path refuses', async () => {
    const task = await heldTask();
    await record(task.id, LATE_FAIL);

    expect(await canContinueAutoMerge(task.id)).toBe(false);
    expect(await canContinueAutoMerge(task.id, { mergeLanded: true })).toBe(false);
    expect(await completeTaskRow(task.id)).toBe(false);
    expect(await verifierConfirmedForCompletion(task.id, 'blocked_pr_retry')).toBe(false);
    expect(await publicationAborted(task.id, 'commit')).toBe(true);
    expect(await hasFreshVerifyRejection(task.id)).toBe(true);
  });

  test('a later admitted review releases it; an equal timestamp does not', async () => {
    const task = await heldTask();
    const failedAt = new Date(Date.now() - 60_000);
    await record(task.id, 'verify_review_admitted', new Date(failedAt.getTime() - 1000));
    await record(task.id, LATE_FAIL, failedAt);
    expect(await canContinueAutoMerge(task.id)).toBe(false);
    await record(task.id, 'verify_review_admitted', failedAt);
    expect(await canContinueAutoMerge(task.id)).toBe(false);

    await record(task.id, 'verify_review_admitted');

    expect(await canContinueAutoMerge(task.id)).toBe(true);
    expect(await verifierConfirmedForCompletion(task.id, 'merge_watcher')).toBe(true);
    expect(await publicationAborted(task.id, 'commit')).toBe(false);
  });

  test('an unreadable failure record stops all of them', async () => {
    const task = await heldTask();
    lateFailUnreadable = true;

    expect(await canContinueAutoMerge(task.id)).toBe(false);
    expect(await verifierConfirmedForCompletion(task.id, 'merge_watcher')).toBe(false);
    expect(await publicationAborted(task.id, 'commit')).toBe(true);
  });
});
