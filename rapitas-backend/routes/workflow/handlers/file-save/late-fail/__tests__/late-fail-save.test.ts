/**
 * late-fail-save.test
 *
 * Task 1663: a failing verify.md from the verifier (or the operator) that
 * arrives after the passing one is accepted and bounced to repair; every other
 * save at verify_done / completed is refused as before.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import {
  FAIL_REPORT,
  LATE_FAIL,
  PASS_REPORT,
  addRun,
  countCause,
  createVerifiedTask,
  db,
  readTask,
  readVerify,
  saveVerify,
} from './late-fail.fixture';
import {
  registerVerifyCompletion,
  resetVerifyCompletionRegistry,
} from '../../../../../../services/workflow/verify-completion-inflight';

afterEach(() => resetVerifyCompletionRegistry());

describe('保存対象のレポートだけで合否を判定する', () => {
  const oldClaim =
    '# 検証レポート\n\n```json:verify-claim\n' +
    JSON.stringify({
      version: 1,
      overall: 'failure',
      runId: 'old',
      sha: 'abc',
      tests: { ran: true, failed: 1, passed: 0 },
    }) +
    '\n```\n';
  for (const jsonBody of [false, true]) {
    for (const previous of [FAIL_REPORT, oldClaim]) {
      test(`旧不合格の後の合格は拒否する（JSON=${jsonBody}、claim=${previous === oldClaim}）`, async () => {
        const task = await createVerifiedTask();
        await addRun(task.id, 'workflow-verifier');
        const content = `${previous}\n\n${PASS_REPORT}`;
        await expect(saveVerify(task.id, jsonBody ? { content } : content)).rejects.toThrow(
          'Invalid workflow transition',
        );
        expect((await readTask(task.id)).workflowStatus).toBe('verify_done');
        expect(await readVerify(task.id)).toBe(PASS_REPORT);
        expect(await countCause(task.id, LATE_FAIL)).toBe(0);
        expect(await countCause(task.id, 'verify_repair')).toBe(0);
      });
    }
  }

  test('公開処理中でも旧不合格の後の合格は保存しない', async () => {
    const task = await createVerifiedTask();
    await addRun(task.id, 'workflow-verifier');
    registerVerifyCompletion(task.id, new Promise(() => {}));
    const { status } = await saveVerify(task.id, `${FAIL_REPORT}\n\n${PASS_REPORT}`);
    expect(status).toBe(202);
    expect((await readTask(task.id)).workflowStatus).toBe('verify_done');
    expect(await readVerify(task.id)).toBe(PASS_REPORT);
    expect(await countCause(task.id, LATE_FAIL)).toBe(0);
  });

  test('旧合格の後の不合格は保存して差し戻す', async () => {
    const task = await createVerifiedTask();
    await addRun(task.id, 'workflow-verifier');
    const { body } = await saveVerify(task.id, `${PASS_REPORT}\n\n${FAIL_REPORT}`);
    expect(body.lateFailAdmitted).toBe(true);
    expect((await readTask(task.id)).workflowStatus).toBe('plan_approved');
    expect(await readVerify(task.id)).toContain('F1:');
    expect(await readVerify(task.id)).not.toContain('検証成功');
    expect(await countCause(task.id, LATE_FAIL)).toBe(1);
    expect(await countCause(task.id, 'verify_repair')).toBe(1);
  });
});

describe('a failing verify.md at verify_done', () => {
  for (const mode of ['workflow-verifier', 'workflow-auto_verifier']) {
    test(`from a running ${mode} is admitted and bounced to repair`, async () => {
      const task = await createVerifiedTask();
      await addRun(task.id, mode);

      const { body } = await saveVerify(task.id, FAIL_REPORT);

      expect(body.lateFailAdmitted).toBe(true);
      expect(body.workflowStatus).toBe('plan_approved');
      expect((await readTask(task.id)).workflowStatus).toBe('plan_approved');
      const causes = (
        await db.workflowTransition.findMany({
          where: { taskId: task.id, cause: { in: [LATE_FAIL, 'verify_repair'] } },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        })
      ).map((t) => t.cause);
      expect(causes).toEqual([LATE_FAIL, 'verify_repair']);
      expect(await countCause(task.id, 'transition_rejected')).toBe(0);
      expect(await countCause(task.id, 'file_saved:verify')).toBe(0);
      expect(await readVerify(task.id)).toContain('F1:');
    });
  }

  for (const source of ['operator', 'ui']) {
    test(`from the operator (${source}) is admitted with no running verifier`, async () => {
      const task = await createVerifiedTask();
      await saveVerify(task.id, FAIL_REPORT, source);
      expect((await readTask(task.id)).workflowStatus).toBe('plan_approved');
      expect(await countCause(task.id, LATE_FAIL)).toBe(1);
    });
  }

  test('without plan.md is bounced to research_done', async () => {
    const task = await createVerifiedTask({}, { plan: false });
    await addRun(task.id, 'workflow-verifier');
    await saveVerify(task.id, FAIL_REPORT);
    expect((await readTask(task.id)).workflowStatus).toBe('research_done');
  });

  test('with only a json:verify-claim overall=failure is admitted', async () => {
    const task = await createVerifiedTask();
    await addRun(task.id, 'workflow-verifier');
    const claim = {
      version: 1,
      overall: 'failure',
      runId: 'r1',
      sha: 'abc',
      tests: { ran: true, failed: 1, passed: 2 },
    };
    await saveVerify(
      task.id,
      `# 検証レポート\n\n\`\`\`json:verify-claim\n${JSON.stringify(claim)}\n\`\`\`\n`,
    );
    expect(await countCause(task.id, LATE_FAIL)).toBe(1);
    expect((await readTask(task.id)).workflowStatus).toBe('plan_approved');
  });

  test('while the passing save is still being published is admitted, not ignored with 202', async () => {
    const task = await createVerifiedTask();
    await addRun(task.id, 'workflow-verifier');
    registerVerifyCompletion(task.id, new Promise(() => {}));

    const { status, body } = await saveVerify(task.id, FAIL_REPORT);

    expect(status).toBe(200);
    expect(body.alreadyInFlight).toBeUndefined();
    expect((await readTask(task.id)).workflowStatus).toBe('plan_approved');
  });

  test('sent twice at once bounces only once', async () => {
    const task = await createVerifiedTask();
    await addRun(task.id, 'workflow-verifier');
    await Promise.allSettled([saveVerify(task.id, FAIL_REPORT), saveVerify(task.id, FAIL_REPORT)]);
    expect(await countCause(task.id, 'verify_repair')).toBe(1);
  });
});

describe('saves that stay refused', () => {
  async function expectRefused(taskId: number, content: string, source?: string) {
    const before = await readTask(taskId);
    await expect(saveVerify(taskId, content, source)).rejects.toThrow(
      'Invalid workflow transition',
    );
    const after = await readTask(taskId);
    expect(after.workflowStatus).toBe(before.workflowStatus);
    expect(after.status).toBe(before.status);
    expect(await readVerify(taskId)).toBe(PASS_REPORT);
    expect(await countCause(taskId, LATE_FAIL)).toBe(0);
  }

  const notFailing: Array<[string, string]> = [
    ['a passing report', `${PASS_REPORT}\n再保存\n`],
    ['a report with no verdict', '# 検証レポート\n\n確認した。\n'],
    [
      'a partial that only waits for publication',
      '# 検証レポート\n\n全体判定: ⚠️ 一部失敗\n\n## 残課題\n- PR の作成は未実施\n',
    ],
  ];
  for (const [name, content] of notFailing) {
    test(`${name}, even from the verifier`, async () => {
      const task = await createVerifiedTask();
      await addRun(task.id, 'workflow-verifier');
      await expectRefused(task.id, content);
    });
  }

  const wrongSavers: Array<[string, Array<[string | null, string]>]> = [
    ['the running implementer', [['workflow-implementer', 'running']]],
    [
      'an implementer running beside the verifier',
      [
        ['workflow-implementer', 'running'],
        ['workflow-verifier', 'running'],
      ],
    ],
    [
      'a run of unknown role beside the verifier',
      [
        [null, 'running'],
        ['workflow-verifier', 'running'],
      ],
    ],
    ['nobody running', []],
    ['a verifier whose run already ended', [['workflow-verifier', 'completed']]],
  ];
  for (const [name, runs] of wrongSavers) {
    test(`from ${name}: neither a failing nor a passing report`, async () => {
      const task = await createVerifiedTask();
      for (const [mode, status] of runs) await addRun(task.id, mode, status);
      await expectRefused(task.id, FAIL_REPORT);
      await expectRefused(task.id, `${PASS_REPORT}\n再保存\n`);
    });
  }

  test('an unknown source header is not the operator', async () => {
    const task = await createVerifiedTask();
    await expectRefused(task.id, FAIL_REPORT, 'constructor');
  });

  test('a completed task, from the verifier and the operator', async () => {
    const task = await createVerifiedTask({ status: 'done', workflowStatus: 'completed' });
    await addRun(task.id, 'workflow-verifier');
    await expectRefused(task.id, FAIL_REPORT);
    await expectRefused(task.id, FAIL_REPORT, 'operator');
  });
});

// Task 1687 d3: the passing verify.md now waits for its review at in_progress.
// While it does (or while its hold waits on a person), only an explicit failure
// from the verifier / operator is admitted; everything else is a 202.
describe('a verify.md while the passing one is still under review (task 1687)', () => {
  const underReview = async (over: Record<string, unknown> = {}) => {
    const task = await createVerifiedTask({ workflowStatus: 'in_progress', ...over });
    await addRun(task.id, 'workflow-verifier');
    return task;
  };
  const transitionOf = (taskId: number, cause: string) =>
    db.workflowTransition.findFirstOrThrow({ where: { taskId, cause } });

  test('a failure from the verifier is admitted and bounced from in_progress', async () => {
    const task = await underReview();
    registerVerifyCompletion(task.id, new Promise(() => {}));
    const { status, body } = await saveVerify(task.id, FAIL_REPORT);
    expect(status).toBe(200);
    expect(body.lateFailAdmitted).toBe(true);
    expect((await readTask(task.id)).workflowStatus).toBe('plan_approved');
    expect(await transitionOf(task.id, LATE_FAIL)).toMatchObject({ fromStatus: 'in_progress' });
    expect(await transitionOf(task.id, 'verify_repair')).toMatchObject({
      fromStatus: 'in_progress',
    });
  });

  test('two failures at once during the review bounce only once', async () => {
    const task = await underReview();
    registerVerifyCompletion(task.id, new Promise(() => {}));
    await Promise.allSettled([saveVerify(task.id, FAIL_REPORT), saveVerify(task.id, FAIL_REPORT)]);
    expect(await countCause(task.id, 'verify_repair')).toBe(1);
  });

  test('a passing re-save is answered 202 and stored nowhere', async () => {
    const task = await underReview();
    registerVerifyCompletion(task.id, new Promise(() => {}));
    const { status, body } = await saveVerify(task.id, `${PASS_REPORT}\n<!-- retry -->`);
    expect(status).toBe(202);
    expect(body).toMatchObject({ alreadyInFlight: true, reviewPending: true });
    expect(await readVerify(task.id)).toBe(PASS_REPORT);
    expect(await countCause(task.id, 'verify_inflight_retry_ignored')).toBe(1);
  });

  test('a passing save while a review hold waits at in_progress is 202', async () => {
    const task = await underReview({ haltReason: 'awaiting_review_decision' });
    const { status, body } = await saveVerify(task.id, PASS_REPORT);
    expect(status).toBe(202);
    expect(body.reviewHeld).toBe(true);
    expect(await countCause(task.id, 'verify_resave_during_review_hold_ignored')).toBe(1);
  });

  test('a failure from the operator during a hold is recorded, and the hold is kept', async () => {
    const task = await underReview({ haltReason: 'awaiting_review_decision' });
    const { body } = await saveVerify(task.id, FAIL_REPORT, 'operator');
    expect(body.lateFailAdmitted).toBe(true);
    expect(await countCause(task.id, LATE_FAIL)).toBe(1);
    expect(await readTask(task.id)).toMatchObject({
      workflowStatus: 'in_progress',
      haltReason: 'awaiting_review_decision',
    });
    expect(await countCause(task.id, 'verify_repair')).toBe(0);
  });
});

// Task 1799: wording is read only when the report carries no readable claim.
describe('申告がある保存と無い保存の受付（task 1799）', () => {
  const successClaim = `\`\`\`json:verify-claim\n${JSON.stringify({
    version: 1,
    overall: 'success',
    runId: 'r1',
    sha: 'abc',
    tests: { ran: true, failed: 0, passed: 2 },
  })}\n\`\`\`\n`;

  test('成功申告があれば本文の不合格は受け付けない', async () => {
    const task = await createVerifiedTask();
    await addRun(task.id, 'workflow-verifier');
    await expect(saveVerify(task.id, `${FAIL_REPORT}\n${successClaim}`)).rejects.toThrow(
      'Invalid workflow transition',
    );
    expect((await readTask(task.id)).workflowStatus).toBe('verify_done');
    expect(await readVerify(task.id)).toBe(PASS_REPORT);
    expect(await countCause(task.id, LATE_FAIL)).toBe(0);
  });

  test.each([
    ['申告なし', FAIL_REPORT],
    ['壊れた申告', `${FAIL_REPORT}\n\`\`\`json:verify-claim\n{`],
  ])('%sの不合格は文言判定で受け付け、不合格の要約で差し戻す', async (_name, content) => {
    const task = await createVerifiedTask();
    await addRun(task.id, 'workflow-verifier');
    const { body } = await saveVerify(task.id, content);
    expect(body.lateFailAdmitted).toBe(true);
    expect((await readTask(task.id)).workflowStatus).toBe('plan_approved');
    const row = await db.workflowTransition.findFirstOrThrow({
      where: { taskId: task.id, cause: 'verify_repair' },
    });
    const { reason } = JSON.parse(row.metadata ?? '{}') as { reason: string };
    expect(reason).toStartWith(
      'verify.md explicitly reports a failed or partial overall verdict; repair is required.',
    );
  });
});
