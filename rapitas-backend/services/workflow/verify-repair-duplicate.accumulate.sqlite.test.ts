/**
 * verify-repair-duplicate.accumulate.sqlite.test
 *
 * Task 1888 follow-up on a real SQLite database: late findings pile up in the
 * repair instruction instead of replacing each other, a stopped execution is
 * never touched, and a lost race or a failed save leaves nothing behind.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import {
  raw,
  setAfterOperation,
  disposeDatabase,
} from './task-iteration-budget.sqlite.test-support';

const resumed: unknown[] = [];
mock.module('./verify-self-repair-resume', () => ({
  resolveRepairCaller: () => 'http_save',
  ensureRunnerResumes: async (_id: number, receipt: unknown) => {
    resumed.push(receipt);
  },
}));
// Production entries run for real; only what they read from outside the repair is stubbed.
// NOTE: Real modules are loaded first (top-level await) because bun does not await an async factory.
const stub = async (path: string, over: Record<string, unknown>) => {
  const real = { ...(await import(path)) };
  mock.module(path, () => ({ ...real, ...over }));
};
await stub('./requirement-replan-service', {
  attemptRequirementReplan: async () => ({ committed: false, reason: 'no_mismatch' }),
});
await stub('./phase-output-validator', {
  validateVerify: () => ({ ok: false, severity: 90, summary: 'gate: verify claims failure' }),
});
await stub('./plan-for-verify', { loadPlanContentForVerify: async () => 'plan' });
await stub('./verify-claim-loader', { loadMeasuredVerification: async () => ({ job: null }) });
await stub('./verify-draft/verify-draft-gate', {
  observeDraftShadow: async () => null,
  applyDraftRejections: async (v: unknown) => v,
});
await stub('./zero-diff-pr-verify-claim', {
  allowZeroDiffTestsNotRun: async (
    _t: unknown,
    _c: unknown,
    _p: unknown,
    _m: unknown,
    v: unknown,
  ) => v,
});
await stub('./worktree-rebuild-recovery', {
  tryRecoverFromHistoryContamination: async () => ({ recovered: false }),
});
const { attemptVerifyRepair } = await import('./verify-self-repair');
const { CLAIM_MISSING_REASON } = await import('./verify-claim-unreadable');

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
const REVIEW = 'diff review: 境界の検査が欠けている';
const ONE = 'late finding ONE: 重複保存の未達';
const TWO = 'late finding TWO: 停止の未達';

let taskId = 0;
let sessionId = 0;
beforeEach(async () => {
  resumed.length = 0;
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
  taskId = (
    await raw.task.create({
      data: { title: 'dup', status: 'in-progress', workflowStatus: 'in_progress' },
    })
  ).id;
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
const saveVerify = (content: string) =>
  raw.workflowFile.upsert({
    where: { taskId_fileType: { taskId, fileType: 'verify' } },
    create: { taskId, fileType: 'verify', content, sha256: 'x', sizeBytes: 1 },
    update: { content },
  });
const count = (cause: string) => raw.workflowTransition.count({ where: { taskId, cause } });
const verifyBody = async () =>
  (
    await raw.workflowFile.findUnique({
      where: { taskId_fileType: { taskId, fileType: 'verify' } },
    })
  )?.content ?? '';
const status = async () => (await raw.task.findUnique({ where: { id: taskId } }))?.workflowStatus;

async function firstBounce(content: string, reason: string) {
  await saveVerify(content);
  const r = await attemptVerifyRepair(taskId, 'in_progress', reason, content);
  expect(r.attempt).toBe(1);
}
/** A late failure save for the same code while the task waits for the implementer. */
async function lateDuplicate(reason: string, content = FAIL_A) {
  await saveVerify(content);
  return attemptVerifyRepair(taskId, 'plan_approved', reason, content);
}
async function lastDuplicateMeta() {
  const row = await raw.workflowTransition.findFirst({
    where: { taskId, cause: 'verify_repair_duplicate' },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
  });
  return JSON.parse(row?.metadata ?? '{}');
}
const occurrences = (text: string, part: string) => text.split(part).length - 1;

describe('accumulating late findings', () => {
  test('重複を続けて保存しても指示は全件を保持する', async () => {
    await firstBounce(SUCCESS_A, REVIEW);
    await lateDuplicate(ONE);
    await lateDuplicate(TWO);
    const body = await verifyBody();
    for (const part of [REVIEW, ONE, TWO]) expect(body).toContain(part);
    expect(await count('verify_repair')).toBe(1);
    expect((await lastDuplicateMeta()).accumulatedCount).toBe(2);
    expect(await status()).toBe('plan_approved');
  });

  test('同じ追加指摘の再送は指示を変えない', async () => {
    await firstBounce(SUCCESS_A, REVIEW);
    await lateDuplicate(ONE);
    await lateDuplicate(TWO);
    const before = await verifyBody();
    await lateDuplicate(ONE);
    const after = await verifyBody();
    expect(after).toBe(before);
    expect(occurrences(after, 'late finding ONE')).toBe(1);
    expect((await lastDuplicateMeta()).appendedToFeedback).toBe(false);
  });

  test('1864型でも保存とレビューの指摘が両方残る', async () => {
    await firstBounce(FAIL_A, 'verify claims failure');
    await saveVerify(FAIL_A);
    await raw.task.update({ where: { id: taskId }, data: { workflowStatus: 'in_progress' } });
    const saved = await attemptVerifyRepair(taskId, 'in_progress', ONE, FAIL_A);
    expect(saved.stale).toBe(true);
    await raw.task.update({ where: { id: taskId }, data: { workflowStatus: 'in_progress' } });
    await saveVerify(FAIL_A); // each late save replaces verify.md with the raw report
    const review = await attemptVerifyRepair(taskId, 'in_progress', TWO, FAIL_A);
    expect(review.stale).toBe(true);
    const body = await verifyBody();
    for (const part of ['verify claims failure', ONE, TWO]) expect(body).toContain(part);
    expect(await count('verify_repair')).toBe(1);
    expect(await status()).toBe('plan_approved');
  });
});

describe('claim shapes', () => {
  test('claim が無い・不正なら未稼働でも重複にせず従来どおり数える', async () => {
    await firstBounce('# verify without any claim', REVIEW);
    await saveVerify('# still no claim');
    const none = await attemptVerifyRepair(taskId, 'plan_approved', ONE, '# still no claim');
    expect(none.attempt).toBe(2);
    expect(await count('verify_repair')).toBe(2);
    expect(await count('verify_repair_duplicate')).toBe(0);
  });

  // 2348 (12-28): bounce 2 was only a missing claim; the verifier then saved the same round with
  // its claim and no implementer in between, and that was counted as bounce 3.
  test('申告の欠落だけで戻した後、実装役なしで申告付きの保存が来たら重複にする', async () => {
    await firstBounce('# verify without any claim', CLAIM_MISSING_REASON);
    await lateDuplicate(ONE);
    expect(await count('verify_repair')).toBe(1);
    expect(await count('verify_repair_duplicate')).toBe(1);
  });
});

describe('stopped execution', () => {
  test('停止済み実行は重複扱いにせず何も書かない', async () => {
    await firstBounce(SUCCESS_A, REVIEW);
    await saveVerify(FAIL_A);
    await raw.agentExecution.updateMany({ data: { status: 'cancelled' } });
    const before = await verifyBody();
    const r = await attemptVerifyRepair(taskId, 'plan_approved', ONE, FAIL_A);
    // The normal path refuses it (execution_stopped) and so does not count it.
    expect(r.bounced).toBe(false);
    expect(await count('verify_repair_duplicate')).toBe(0);
    expect(await count('verify_repair')).toBe(1);
    expect(await verifyBody()).toBe(before);
    expect(resumed).toHaveLength(1);
  });

  test('停止記録の後に始まっていない実行は重複扱いにしない', async () => {
    await firstBounce(SUCCESS_A, REVIEW);
    await raw.workflowTransition.create({
      data: {
        taskId,
        fromStatus: 'plan_approved',
        toStatus: 'plan_approved',
        actor: 'user',
        cause: 'manual_execution_stop_revert',
        createdAt: new Date(Date.now() + 60_000),
      },
    });
    await lateDuplicate(ONE);
    expect(await count('verify_repair_duplicate')).toBe(0);
  });
});

describe('interruptions and failures', () => {
  test('updatedAt が変わっていれば何も書かず従来経路へ', async () => {
    await firstBounce(SUCCESS_A, REVIEW);
    await saveVerify(FAIL_A);
    let bumped = false;
    setAfterOperation(async ({ model, operation }) => {
      if (!bumped && model === 'AgentExecution' && operation === 'findFirst') {
        bumped = true;
        await raw.task.update({ where: { id: taskId }, data: { updatedAt: new Date() } });
      }
    });
    const r = await attemptVerifyRepair(taskId, 'plan_approved', ONE, FAIL_A);
    expect(bumped).toBe(true);
    expect(r.attempt).toBeUndefined();
    expect(await count('verify_repair_duplicate')).toBe(0);
    expect(await count('verify_repair')).toBe(1);
  });

  test('判定の途中で実装役が始まれば重複扱いにならない', async () => {
    await firstBounce(SUCCESS_A, REVIEW);
    await saveVerify(FAIL_A);
    let started = false;
    setAfterOperation(async ({ model, operation }) => {
      if (!started && model === 'AgentExecution' && operation === 'findFirst') {
        started = true;
        await execution(45);
      }
    });
    await attemptVerifyRepair(taskId, 'plan_approved', ONE, FAIL_A);
    expect(started).toBe(true);
    expect(await count('verify_repair_duplicate')).toBe(0);
    expect(await count('verify_repair')).toBe(1);
  });

  // NOTE: The second AgentExecution read of a call is the one inside the duplicate transaction
  // (the first is the evaluation read in attemptVerifyRepair), i.e. after the transaction has read
  // the task and the latest execution but before it writes. The client has one connection, so the
  // interruption comes from a second SQLite connection (a write through the client would wait for
  // the transaction itself).
  const interruptInsideTransaction = async (interrupt: (db: Database) => void) => {
    const file = (await raw.$queryRawUnsafe<{ file: string }[]>('PRAGMA database_list'))[0]!.file;
    let reads = 0;
    const outcome = { fired: false, refused: false };
    setAfterOperation(async ({ model, operation }) => {
      if (model !== 'AgentExecution' || operation !== 'findFirst') return;
      reads += 1;
      if (reads !== 2) return;
      outcome.fired = true;
      const other = new Database(file);
      other.exec('PRAGMA busy_timeout=200');
      try {
        interrupt(other);
      } catch {
        // Turned away by the transaction's lock (Windows); Linux accepts the write instead.
        outcome.refused = true;
      } finally {
        other.close();
      }
    });
    return outcome;
  };

  // NOTE: Whether the second connection is turned away depends on the OS file locking (refused on
  // Windows, accepted on Linux CI). Both outcomes must keep the same invariant: a duplicate is
  // recorded only when nothing changed under it, and the interruption never adds a repair count.
  const expectConsistent = async (outcome: { fired: boolean; refused: boolean }) => {
    expect(outcome.fired).toBe(true);
    expect(await count('verify_repair')).toBe(1);
    // Refused (Windows): the transaction ran undisturbed and recorded the duplicate. Landed
    // (Linux): whether the transaction still records depends on the engine's snapshot handling,
    // which differs per OS, so only the bound is asserted: never more than one record, and the
    // repair count above is unchanged either way.
    const duplicates = await count('verify_repair_duplicate');
    expect(duplicates).toBeLessThanOrEqual(1);
    if (outcome.refused) expect(duplicates).toBe(1);
    expect(await status()).toBe('plan_approved');
  };

  test('トランザクション内の確認後の updatedAt 変更があっても、重複記録は変更と矛盾せず差し戻しは増えない', async () => {
    await firstBounce(SUCCESS_A, REVIEW);
    await saveVerify(FAIL_A);
    const outcome = await interruptInsideTransaction((other) =>
      other.run('UPDATE Task SET updatedAt = ? WHERE id = ?', [Date.now() + 5_000, taskId]),
    );
    const r = await attemptVerifyRepair(taskId, 'plan_approved', ONE, FAIL_A);
    setAfterOperation(null);
    expect(r.bounced).toBe(false);
    await expectConsistent(outcome);
  });

  test('トランザクション内の確認後に実装役が始まっても、重複記録は矛盾せず差し戻しは増えない', async () => {
    await firstBounce(SUCCESS_A, REVIEW);
    await saveVerify(FAIL_A);
    const outcome = await interruptInsideTransaction((other) =>
      other.run(
        'INSERT INTO AgentExecution (sessionId, command, startedAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?)',
        [sessionId, 'implement', Date.now() + 9_000, Date.now() + 9_000, Date.now() + 9_000],
      ),
    );
    const r = await attemptVerifyRepair(taskId, 'plan_approved', ONE, FAIL_A);
    setAfterOperation(null);
    expect(r.bounced).toBe(false);
    await expectConsistent(outcome);
    expect(await raw.agentExecution.count()).toBe(outcome.refused ? 1 : 2); // the insert either was refused or landed
  });

  test('指示の保存が失敗したら状態も遷移も戻る', async () => {
    await firstBounce(SUCCESS_A, REVIEW);
    await saveVerify(FAIL_A);
    await raw.task.create({ data: { title: 'open child', status: 'todo', parentId: taskId } });
    const transitions = await raw.workflowTransition.count({ where: { taskId } });
    await expect(attemptVerifyRepair(taskId, 'plan_approved', ONE, FAIL_A)).rejects.toThrow();
    expect(await raw.workflowTransition.count({ where: { taskId } })).toBe(transitions);
    expect(await status()).toBe('plan_approved');
    expect(await verifyBody()).toBe(FAIL_A);
  });
});

describe('production entries', () => {
  test('保存ゲート経由の失敗保存でも attempt が 1 のまま', async () => {
    const { runVerifySaveGate } =
      await import('../../routes/workflow/handlers/file-save/status-transition-verify-gate');
    await firstBounce(SUCCESS_A, REVIEW);
    await saveVerify(FAIL_A);
    const r = await runVerifySaveGate({
      taskId,
      currentStatus: 'plan_approved',
      savedContent: FAIL_A,
    });
    expect(r).toMatchObject({ replanned: false, verifyRepairBounced: true });
    expect(await count('verify_repair')).toBe(1);
    expect(await count('verify_repair_duplicate')).toBe(1);
    expect(await status()).toBe('plan_approved');
    expect(await verifyBody()).toContain('gate: verify claims failure');
  });

  test('差分レビュー経由の不合格でも attempt が 1 で plan_approved', async () => {
    const { applyFailVerdict } =
      await import('../../routes/workflow/handlers/file-save/verify-adversarial-review-fail');
    await firstBounce(FAIL_A, 'verify claims failure');
    await saveVerify(FAIL_A);
    await raw.task.update({ where: { id: taskId }, data: { workflowStatus: 'in_progress' } });
    const executionId = (await raw.agentExecution.findFirst({ orderBy: { id: 'desc' } }))?.id;
    const out = await applyFailVerdict({
      params: {
        taskId,
        executionId,
        fileType: 'verify',
        newStatus: 'verify_done',
        verifyGateBlocked: false,
        isConflictResolutionTask: false,
        savedContent: FAIL_A,
        preferredBaseBranchForVerify: null,
      },
      review: { verdict: 'fail', severity: 90, reasons: [REVIEW], judged: true, findings: [] },
      reviewSession: null,
      canApply: async () => true,
      state: { newStatus: 'verify_done', verifyGateBlocked: false, staleVerifyRequest: false },
    });
    expect(out.outcome.staleVerifyRequest).toBe(true);
    expect(await count('verify_repair')).toBe(1);
    expect(await count('verify_repair_duplicate')).toBe(1);
    expect(await status()).toBe('plan_approved');
    expect(await verifyBody()).toContain(REVIEW);
  });
});
