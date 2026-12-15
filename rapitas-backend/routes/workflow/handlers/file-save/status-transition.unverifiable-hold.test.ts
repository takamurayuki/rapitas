/**
 * status-transition.unverifiable-hold.test
 *
 * Task 1890: a saved verify.md whose job has no readable passed count is held
 * as an infrastructure problem, never bounced to the implementer. Runs the save
 * entry with the real validator and the real blocked writer.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import {
  createBlockedWriteFakeDb,
  metadataOf,
} from '../../../../tests/helpers/blocked-write-fake-db';
import type { MeasuredJob } from '../../../../services/workflow/verify-claim';

const TASK_ID = 1890;
const CAUSE = 'verification_unverifiable_hold';

let fake = createBlockedWriteFakeDb();
const prisma = {
  get task() {
    return fake.db.task;
  },
  get workflowTransition() {
    return fake.db.workflowTransition;
  },
  $transaction: <T>(fn: (tx: unknown) => Promise<T>) => fake.db.$transaction(fn),
  notification: { create: async () => ({}) },
};
mock.module('../../../../config', () => ({ prisma }));
mock.module('../../../../config/database', () => ({ prisma }));
mock.module('../../../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));
mock.module('../../../../services/communication/notification-service', () => ({
  createNotification: async () => ({}),
}));
mock.module('../../../../services/workflow/requirement-replan-service', () => ({
  attemptRequirementReplan: async () => ({ committed: false, reason: 'no_mismatch' }),
}));
mock.module('../../../../services/workflow/plan-for-verify', () => ({
  loadPlanContentForVerify: async () => undefined,
}));
let measured: MeasuredJob;
let duringLoad = () => {};
mock.module('../../../../services/workflow/verify-claim-loader', () => ({
  loadMeasuredVerification: async () => {
    duringLoad();
    return { job: measured };
  },
}));
mock.module('../../../../services/workflow/verify-draft/verify-draft-gate', () => ({
  observeDraftShadow: async () => false,
  applyDraftRejections: async (validation: unknown) => validation,
}));
const attemptVerifyRepair = mock(
  async (_taskId: number, _status: string | null, _reason: string, _content: string) => ({
    bounced: true,
    newStatus: 'plan_approved',
    attempt: 1,
  }),
);
mock.module('../../../../services/workflow/verify-self-repair', () => ({
  attemptVerifyRepair,
}));
mock.module('../../../../services/workflow/review-hold', () => ({
  probeReviewHold: async () => ({ state: 'clear' }),
}));
const markFailed = mock(async () => {});
mock.module('./shared', () => ({
  markLatestExecutionFailed: markFailed,
  wasNonConvergenceCutoffJustRecorded: async () => false,
}));
mock.module('./late-fail/requeue', () => ({ requeueLateFailRepair: async () => {} }));

const { computeAndApplyStatusTransition } = await import('./status-transition');
const { attachBlockedCauses } = await import('../../../../services/task/blocked-cause');

const report = (overall: 'success' | 'failure', passed: number | null, ran: boolean) =>
  [
    '## 検証結果サマリ',
    '## テスト結果',
    '## チェックリスト',
    '```json:verify-claim',
    JSON.stringify({
      version: 1,
      overall,
      runId: 'r1',
      sha: 's1',
      tests: { ran, failed: 0, passed },
      criteria: [],
    }),
    '```',
  ].join('\n');
const UNREADABLE = report('success', null, false);

const jobWith = (check: object, ok: boolean): MeasuredJob => ({
  runId: 'r1',
  revision: 's1',
  status: 'completed',
  ok,
  unverifiable: false,
  checks: [{ name: 'test', ran: true, ok: true, errorCount: 0, ...check }],
});

const save = (savedContent: string, extra: { lateFail?: boolean } = {}) =>
  computeAndApplyStatusTransition({
    taskId: TASK_ID,
    fileType: 'verify',
    currentStatus: 'in_progress',
    savedContent,
    ...extra,
  });

beforeEach(() => {
  fake = createBlockedWriteFakeDb({ tasks: [{ id: TASK_ID, title: 'probe' }] });
  measured = jobWith({ ran: false, ok: false, unverifiable: true }, false);
  duringLoad = () => {};
  attemptVerifyRepair.mockClear();
  markFailed.mockClear();
});

const expectHeld = async () => {
  expect(attemptVerifyRepair).not.toHaveBeenCalled();
  expect(fake.state.tasks[0]).toMatchObject({ status: 'blocked', workflowStatus: 'in_progress' });
  expect(fake.state.rows.map((r) => r.cause)).toEqual([CAUSE]);
  const metadata = metadataOf(fake.state.rows[0]);
  expect(metadata).toMatchObject({
    unverifiableChecks: ['test'],
    holdKind: 'verify_test_count_unreadable',
    taskStatusTo: 'blocked',
  });
  expect(metadata.reason).toContain('成功件数を読み取れませんでした');
  const [listed] = await attachBlockedCauses(fake.db as never, [
    { id: TASK_ID, status: 'blocked' },
  ]);
  expect(listed.blockedCause).toBe(`${CAUSE}:test`);
};

describe('verify.md の保存', () => {
  test('件数を読めない保存は保留し修復を呼ばない', async () => {
    const result = await save(UNREADABLE);
    expect(result.newStatus).toBeUndefined();
    await expectHeld();
    expect(markFailed).toHaveBeenCalledTimes(1);
  });

  test('件数なしの合格ジョブを引く失敗主張も保留する', async () => {
    measured = jobWith({}, true);
    await save(report('failure', null, true));
    await expectHeld();
  });

  test('測定が ok の失敗主張は failed too と書かない', async () => {
    measured = jobWith({ passedCount: 3 }, true);
    await save(report('failure', 3, true));
    expect(attemptVerifyRepair).toHaveBeenCalledTimes(1);
    const reason = attemptVerifyRepair.mock.calls[0][2];
    expect(reason).toContain('although the measured job passed');
    expect(reason).not.toContain('measured job failed too');
  });

  test('タスクが先に進んでいれば保留しない', async () => {
    duringLoad = () => {
      fake.state.tasks[0].workflowStatus = 'verify_done';
    };
    await save(UNREADABLE);
    expect(attemptVerifyRepair).not.toHaveBeenCalled();
    expect(fake.state.tasks[0].status).toBe('in-progress');
    expect(fake.state.rows).toHaveLength(0);
    expect(markFailed).not.toHaveBeenCalled();
  });

  test('書き込みに失敗しても差し戻さない', async () => {
    fake.fail.taskUpdate = 1;
    await save(UNREADABLE);
    await expectHeld();

    fake = createBlockedWriteFakeDb({ tasks: [{ id: TASK_ID }] });
    fake.fail.taskUpdate = 2;
    const result = await save(UNREADABLE);
    expect(result.newStatus).toBeUndefined();
    expect(attemptVerifyRepair).not.toHaveBeenCalled();
    expect(fake.holdRows()).toHaveLength(0);
    expect(metadataOf(fake.rowsWithCause(CAUSE)[0])).toMatchObject({
      blockWriteFailed: true,
      unverifiableChecks: ['test'],
    });
  });

  test('合格後の件数を読めない不合格提出も保留し差し戻さない', async () => {
    fake = createBlockedWriteFakeDb({
      tasks: [{ id: TASK_ID }],
      rows: [{ taskId: TASK_ID, cause: 'late_fail_verify_admitted', toStatus: 'in_progress' }],
    });
    const result = await save(report('failure', null, false), { lateFail: true });
    expect(result.newStatus).toBeUndefined();
    expect(attemptVerifyRepair).not.toHaveBeenCalled();
    expect(fake.state.tasks[0].status).toBe('blocked');
    expect(metadataOf(fake.rowsWithCause(CAUSE)[0])).toMatchObject({
      unverifiableChecks: ['test'],
    });
  });
});
