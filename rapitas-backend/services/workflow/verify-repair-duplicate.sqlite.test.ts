/**
 * verify-repair-duplicate.sqlite.test
 *
 * Tasks 1863/1864 on a real SQLite database: a rejection of the same code that
 * arrives before any implementer ran must not count as another repair, and the
 * task must be left at plan_approved waiting for the implementer.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import {
  raw,
  setAfterOperation,
  disposeDatabase,
} from './task-iteration-budget.sqlite.test-support';

const resumed: unknown[] = [];
let failResume = false;
mock.module('./verify-self-repair-resume', () => ({
  resolveRepairCaller: () => 'http_save',
  ensureRunnerResumes: async (_id: number, receipt: unknown) => {
    if (failResume) throw new Error('queue down');
    resumed.push(receipt);
  },
}));
const { attemptVerifyRepair } = await import('./verify-self-repair');

const claim = (overall: 'success' | 'failure', sha: string) =>
  `# verify\n\n\`\`\`json:verify-claim\n${JSON.stringify({
    version: 1,
    overall,
    runId: `run-${overall}`,
    sha,
    tests: { ran: true, failed: overall === 'success' ? 0 : 1, passed: 3 },
  })}\n\`\`\`\n`;
const SUCCESS_A = claim('success', 'a'.repeat(40));
const FAIL_A = claim('failure', 'a'.repeat(40));
const FAIL_B = claim('failure', 'b'.repeat(40));
const REVIEW = 'diff review: 境界の検査が欠けている';
const LATE = 'verifier found: 重複保存の未達XYZ';

let taskId = 0;
let sessionId = 0;
beforeEach(async () => {
  resumed.length = 0;
  failResume = false;
  setAfterOperation(null);
  for (const m of [
    'workflowTransition',
    'workflowFileVersion',
    'workflowFile',
    'agentExecution',
    'agentSession',
    'developerModeConfig',
    'activityLog',
    'task',
  ] as const)
    await (raw[m] as unknown as { deleteMany(): Promise<unknown> }).deleteMany();
  const task = await raw.task.create({
    data: { title: 'dup', status: 'in-progress', workflowStatus: 'in_progress' },
  });
  taskId = task.id;
  const cfg = await raw.developerModeConfig.create({ data: { taskId } });
  sessionId = (await raw.agentSession.create({ data: { configId: cfg.id } })).id;
  await raw.workflowFile.create({
    data: { taskId, fileType: 'plan', content: 'plan', sha256: 'p', sizeBytes: 4 },
  });
  await execution(1);
});
afterAll(disposeDatabase);

const execution = (minute: number) =>
  raw.agentExecution.create({
    data: {
      sessionId,
      command: 'verify',
      startedAt: new Date(Date.UTC(2026, 11, 9, 0, minute)),
      createdAt: new Date(Date.UTC(2026, 11, 9, 0, minute)),
    },
  });
const saveVerify = async (content: string) => {
  await raw.workflowFile.upsert({
    where: { taskId_fileType: { taskId, fileType: 'verify' } },
    create: { taskId, fileType: 'verify', content, sha256: 'x', sizeBytes: 1 },
    update: { content },
  });
};
const setStatus = (workflowStatus: string) =>
  raw.task.update({ where: { id: taskId }, data: { workflowStatus } });
const status = async () => (await raw.task.findUnique({ where: { id: taskId } }))?.workflowStatus;
const count = (cause: string) => raw.workflowTransition.count({ where: { taskId, cause } });
const verifyBody = async () =>
  (
    await raw.workflowFile.findUnique({
      where: { taskId_fileType: { taskId, fileType: 'verify' } },
    })
  )?.content ?? '';

/** The first bounce, made through the production entry. */
async function firstBounce(content: string, reason: string, from = 'in_progress') {
  await saveVerify(content);
  const r = await attemptVerifyRepair(taskId, from, reason, content);
  expect(r.attempt).toBe(1);
  return r;
}
/** Leaves reviewPending on the task the way the late save does (1864). */
async function lateSaveForReview(content: string) {
  await saveVerify(content);
  await setStatus('in_progress');
  await raw.workflowTransition.create({
    data: {
      taskId,
      fromStatus: 'plan_approved',
      toStatus: 'in_progress',
      actor: 'system',
      cause: 'file_saved:verify',
      metadata: JSON.stringify({ reviewPending: true }),
    },
  });
}
async function expectWaitingForImplementer() {
  const task = await raw.task.findUnique({ where: { id: taskId } });
  expect(task?.workflowStatus).toBe('plan_approved');
  const last = await raw.workflowTransition.findFirst({
    where: { taskId },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
  });
  expect(last?.metadata ?? '').not.toContain('reviewPending');
}

describe('1863: success → diff review fails → same-SHA failure save', () => {
  test('1863: 同じ SHA の失敗の保存は attempt を増やさない', async () => {
    await firstBounce(SUCCESS_A, REVIEW);
    await saveVerify(FAIL_A);
    const r = await attemptVerifyRepair(taskId, 'plan_approved', LATE, FAIL_A);
    expect(r).toEqual({ bounced: false, stale: true });
    expect(await count('verify_repair')).toBe(1);
    const dup = await raw.workflowTransition.findFirst({
      where: { taskId, cause: 'verify_repair_duplicate' },
    });
    const meta = JSON.parse(dup?.metadata ?? '{}');
    expect(meta.reason).toBe(LATE);
    expect(meta.duplicateReason).toContain('not counted');
    expect(meta.repairAttempt).toBe(1);
    expect(meta.attempt).toBeUndefined();
    await expectWaitingForImplementer();
    expect(resumed).toHaveLength(2); // the first bounce and the duplicate each re-queue once
  });

  test('重複で保存された新しい未達が進行中の指示に足される', async () => {
    await firstBounce(SUCCESS_A, REVIEW);
    await saveVerify(FAIL_A);
    await attemptVerifyRepair(taskId, 'plan_approved', LATE, FAIL_A);
    const body = await verifyBody();
    expect(body).toContain(REVIEW);
    expect(body).toContain(LATE);
    expect(body).toContain('repair-feedback:start');
  });

  test('同一内容の重複は指示に二重追記しない', async () => {
    await firstBounce(SUCCESS_A, REVIEW);
    await saveVerify(FAIL_A);
    await attemptVerifyRepair(taskId, 'plan_approved', REVIEW, FAIL_A);
    const body = await verifyBody();
    expect(body.split(REVIEW).length - 1).toBe(1);
    const dup = await raw.workflowTransition.findFirst({
      where: { taskId, cause: 'verify_repair_duplicate' },
    });
    expect(JSON.parse(dup?.metadata ?? '{}').appendedToFeedback).toBe(false);
  });

  test('重複が2回続いても attempt が増えない', async () => {
    await firstBounce(SUCCESS_A, REVIEW);
    for (const reason of [LATE, 'another late miss']) {
      await saveVerify(FAIL_A);
      await attemptVerifyRepair(taskId, 'plan_approved', reason, FAIL_A);
    }
    expect(await count('verify_repair')).toBe(1);
    expect(await count('verify_repair_duplicate')).toBe(2);
    expect(await count('verify_repair_non_repairable')).toBe(0);
  });

  test('着手済み・異なる SHA は従来どおり数える', async () => {
    await firstBounce(SUCCESS_A, REVIEW);
    await raw.workflowTransition.create({
      data: {
        taskId,
        fromStatus: 'plan_approved',
        toStatus: 'in_progress',
        actor: 'system',
        cause: 'phase_completed:implementer',
      },
    });
    await execution(30);
    await saveVerify(FAIL_B);
    const r = await attemptVerifyRepair(taskId, 'plan_approved', LATE, FAIL_B);
    expect(r.attempt).toBe(2);
    expect(await count('verify_repair_duplicate')).toBe(0);
    expect(await count('verify_repair_late_result')).toBe(0);
  });

  test('検証役だけが再起動して同じ SHA の失敗を保存しても数えない', async () => {
    await firstBounce(SUCCESS_A, REVIEW);
    await execution(30);
    await saveVerify(FAIL_A);
    const r = await attemptVerifyRepair(taskId, 'plan_approved', LATE, FAIL_A);
    expect(r).toEqual({ bounced: false, stale: true });
    expect(await count('verify_repair')).toBe(1);
    expect(await count('verify_repair_duplicate')).toBe(1);
    expect(await verifyBody()).toContain(REVIEW);
    await expectWaitingForImplementer();
  });

  test('別の検証実行が追加の未達を報告したら指示に足し、数えない', async () => {
    await firstBounce(SUCCESS_A, REVIEW);
    await execution(30);
    await saveVerify(FAIL_A);
    await attemptVerifyRepair(taskId, 'plan_approved', LATE, FAIL_A);
    await execution(31);
    await saveVerify(FAIL_A);
    await attemptVerifyRepair(taskId, 'plan_approved', 'second rerun miss', FAIL_A);
    expect(await count('verify_repair')).toBe(1);
    expect(await count('verify_repair_duplicate')).toBe(2);
    const body = await verifyBody();
    expect(body).toContain('重複保存の未達XYZ');
    expect(body).toContain('second rerun miss');
  });

  // An implementer-session execution; startedAt null models a row that is created but never started.
  const implementerExecution = async (createdAt: Date, startedAt: Date | null) => {
    const base = await raw.agentSession.findUniqueOrThrow({ where: { id: sessionId } });
    const session = await raw.agentSession.create({
      data: { configId: base.configId, mode: 'workflow-implementer' },
    });
    return raw.agentExecution.create({
      data: {
        sessionId: session.id,
        command: 'implement the plan',
        status: startedAt ? 'running' : 'pending',
        startedAt,
        createdAt,
      },
    });
  };
  // Implementer already started: a late verdict about the same code (or code we cannot read) is
  // a stale result — it changes no count, no status, no instruction and re-queues nothing.
  const IMPLEMENTER_SIGNS: Array<[string, () => Promise<unknown>]> = [
    [
      'キューの実装フェーズが実行中',
      () =>
        raw.workflowQueueItem.create({
          data: { taskId, status: 'running', currentPhase: 'implement', startedAt: new Date() },
        }),
    ],
    [
      '実装役の実行が開始のみ',
      () => implementerExecution(new Date(Date.now() + 5_000), new Date(Date.now() + 5_000)),
    ],
    [
      '作成は差し戻し前・開始は差し戻し後の実装役',
      () => implementerExecution(new Date(Date.now() - 600_000), new Date(Date.now() + 5_000)),
    ],
    [
      '実装役が完了済み',
      () =>
        raw.workflowTransition.create({
          data: {
            taskId,
            fromStatus: 'plan_approved',
            toStatus: 'in_progress',
            actor: 'system',
            cause: 'phase_completed:implementer',
          },
        }),
    ],
  ];
  const NO_CLAIM = '# verify\n\n失敗';
  const BROKEN = '# verify\n\n```json:verify-claim\n{broken\n```';
  const LATE_VERDICTS: Array<[string, string, string]> = [
    ['同じ SHA の失敗を古い検証役が保存', FAIL_A, LATE],
    ['claim の無い verify.md', NO_CLAIM, LATE],
    ['壊れた claim の verify.md', BROKEN, LATE],
    ['遅れた差分レビューの不合格', FAIL_A, REVIEW],
  ];
  for (const [sign, start] of IMPLEMENTER_SIGNS)
    for (const [verdict, content, reason] of LATE_VERDICTS)
      test(`着手済み・同じ SHA は何も変えず理由だけ残す（${sign} / ${verdict}）`, async () => {
        await firstBounce(SUCCESS_A, REVIEW);
        await start();
        await setStatus('in_progress');
        await saveVerify(content);
        const resumes = resumed.length;
        const r = await attemptVerifyRepair(taskId, 'in_progress', reason, content);
        expect(r).toEqual({ bounced: false, stale: true });
        expect(await count('verify_repair')).toBe(1);
        expect(await count('verify_repair_duplicate')).toBe(0);
        expect(await count('verify_repair_late_result')).toBe(1);
        expect(await status()).toBe('in_progress');
        expect(resumed.length).toBe(resumes);
        expect(await verifyBody()).toBe(content);
        const late = await raw.workflowTransition.findFirst({
          where: { taskId, cause: 'verify_repair_late_result' },
        });
        expect(late?.metadata).toContain('stale result');
        expect(late?.metadata ?? '').not.toContain('"attempt"');
      });

  // Not started: a verifier whose prompt quotes the plan, and an implementer row that never started.
  const NOT_STARTED: Array<[string, () => Promise<unknown>]> = [
    [
      '検証役の command が implementer を含む',
      () =>
        raw.agentExecution.create({
          data: {
            sessionId,
            command: 'verify: the implementer must add tests (plan)',
            status: 'running',
            startedAt: new Date(Date.now() + 5_000),
            createdAt: new Date(Date.now() + 5_000),
          },
        }),
    ],
    [
      '実装役の実行が pending のまま（startedAt なし）',
      () => implementerExecution(new Date(), null),
    ],
    [
      '差し戻し前に開始した実装役',
      () => implementerExecution(new Date(Date.now() - 900_000), new Date(Date.now() - 600_000)),
    ],
  ];
  for (const [label, create] of NOT_STARTED)
    test(`未着手として重複にする（${label}）`, async () => {
      await firstBounce(SUCCESS_A, REVIEW);
      await create();
      await saveVerify(FAIL_A);
      const r = await attemptVerifyRepair(taskId, 'plan_approved', LATE, FAIL_A);
      expect(r).toEqual({ bounced: false, stale: true });
      expect(await count('verify_repair')).toBe(1);
      expect(await count('verify_repair_duplicate')).toBe(1);
      expect(await count('verify_repair_late_result')).toBe(0);
      expect(await status()).toBe('plan_approved');
      expect(await verifyBody()).toContain(LATE);
    });

  test('着手済みの遅れた結果が続いても冪等で、回数は増えない', async () => {
    await firstBounce(SUCCESS_A, REVIEW);
    await IMPLEMENTER_SIGNS[1]![1]();
    await setStatus('in_progress');
    for (const reason of [LATE, LATE]) {
      await saveVerify(FAIL_A);
      await attemptVerifyRepair(taskId, 'in_progress', reason, FAIL_A);
    }
    expect(await count('verify_repair')).toBe(1);
    expect(await count('verify_repair_late_result')).toBe(2);
    expect(await status()).toBe('in_progress');
  });

  // Not started + a sha we cannot read: never a duplicate — counted as before (the safe side).
  for (const [label, content] of [
    ['今回の claim 無し', NO_CLAIM],
    ['今回の claim 破損', BROKEN],
  ] as const)
    test(`未着手でも SHA が読めなければ従来どおり数える（${label}）`, async () => {
      await firstBounce(SUCCESS_A, REVIEW);
      await saveVerify(content);
      const r = await attemptVerifyRepair(taskId, 'plan_approved', LATE, content);
      expect(r.attempt).toBe(2);
      expect(await count('verify_repair_duplicate')).toBe(0);
      expect(await count('verify_repair_late_result')).toBe(0);
    });

  test('未着手でも基準の差し戻しが SHA を記録していなければ従来どおり数える', async () => {
    await firstBounce(NO_CLAIM, REVIEW);
    await saveVerify(FAIL_A);
    const r = await attemptVerifyRepair(taskId, 'plan_approved', LATE, FAIL_A);
    expect(r.attempt).toBe(2);
    expect(await count('verify_repair_duplicate')).toBe(0);
  });

  test('重複の後の再キューが失敗しても差し戻しとして数えない', async () => {
    await firstBounce(SUCCESS_A, REVIEW);
    await saveVerify(FAIL_A);
    failResume = true;
    const r = await attemptVerifyRepair(taskId, 'plan_approved', LATE, FAIL_A);
    expect(r).toEqual({ bounced: false, stale: true });
    expect(await count('verify_repair')).toBe(1);
    expect(await count('verify_repair_duplicate')).toBe(1);
  });

  test('SHA が異なれば重複にしない', async () => {
    await firstBounce(SUCCESS_A, REVIEW);
    await saveVerify(FAIL_B);
    const r = await attemptVerifyRepair(taskId, 'plan_approved', LATE, FAIL_B);
    expect(r.attempt).toBe(2);
  });

  test('予算リセット前の差し戻しは基準にしない', async () => {
    await firstBounce(SUCCESS_A, REVIEW);
    await raw.workflowTransition.create({
      data: {
        taskId,
        fromStatus: 'awaiting_question',
        toStatus: 'plan_approved',
        actor: 'user',
        cause: 'question_resolved',
        createdAt: new Date(Date.now() + 60_000),
      },
    });
    await saveVerify(FAIL_A);
    const r = await attemptVerifyRepair(taskId, 'plan_approved', LATE, FAIL_A);
    expect(r.attempt).toBe(1);
    expect(await count('verify_repair_duplicate')).toBe(0);
  });

  test('verify.md が入れ替わっていれば重複として書かない', async () => {
    await firstBounce(SUCCESS_A, REVIEW);
    await saveVerify(FAIL_B);
    const r = await attemptVerifyRepair(taskId, 'plan_approved', LATE, FAIL_A);
    expect(await count('verify_repair_duplicate')).toBe(0);
    expect(r.bounced).toBe(false);
  });

  test('重複判定が例外なら従来どおり数える', async () => {
    await firstBounce(SUCCESS_A, REVIEW);
    await saveVerify(FAIL_A);
    let thrown = false;
    setAfterOperation(async ({ model, operation }) => {
      if (!thrown && model === 'WorkflowTransition' && operation === 'findFirst') {
        thrown = true;
        throw new Error('read failed');
      }
    });
    const r = await attemptVerifyRepair(taskId, 'plan_approved', LATE, FAIL_A);
    expect(thrown).toBe(true);
    expect(r.attempt).toBe(2);
  });
});

describe('1864: failure save bounces → late save → diff review fails', () => {
  test('1864: 差分レビュー不合格の重複は attempt を増やさず指示に足す', async () => {
    await firstBounce(FAIL_A, 'verify claims failure');
    await lateSaveForReview(FAIL_A);
    const r = await attemptVerifyRepair(taskId, 'in_progress', REVIEW, FAIL_A, {
      findings: [{ summary: 'x' }],
    });
    expect(r).toEqual({ bounced: false, stale: true });
    expect(await count('verify_repair')).toBe(1);
    const body = await verifyBody();
    expect(body).toContain('verify claims failure');
    expect(body).toContain(REVIEW);
    const dup = await raw.workflowTransition.findFirst({
      where: { taskId, cause: 'verify_repair_duplicate' },
    });
    expect(JSON.parse(dup?.metadata ?? '{}').findings).toEqual([{ summary: 'x' }]);
    await expectWaitingForImplementer();
  });

  test('差し戻しの無い in_progress の失敗は従来どおり数える', async () => {
    await saveVerify(FAIL_A);
    const r = await attemptVerifyRepair(taskId, 'in_progress', 'claims failure', FAIL_A);
    expect(r).toMatchObject({ bounced: true, attempt: 1, newStatus: 'plan_approved' });
    expect(await count('verify_repair_duplicate')).toBe(0);
  });

  test('executionId が null なら重複扱いにしない', async () => {
    await raw.agentExecution.deleteMany();
    await firstBounce(FAIL_A, 'first');
    await lateSaveForReview(FAIL_A);
    const r = await attemptVerifyRepair(taskId, 'in_progress', REVIEW, FAIL_A);
    expect(r.attempt).toBe(2);
  });
});
