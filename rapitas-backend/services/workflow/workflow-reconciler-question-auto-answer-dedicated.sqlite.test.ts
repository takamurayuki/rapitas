/** 完了条件、計画の決定事項、自己点検を実際の回答経路と一時 SQLite で確認する。 */
import { expect, mock, test } from 'bun:test';
import {
  adoptedCause,
  artifact,
  db,
  fileDigest,
  healStaleQuestionAutoAnswer,
  notices,
  now,
  onBeforeTransaction,
  redispatch,
  rows,
  scan,
  state,
} from './workflow-reconciler-question-auto-answer-file-split.fixtures';

const { applyQuestionAnswerByKind } =
  await import('../../routes/workflow/handlers/workflow-handlers-resume-dispatch');

const { applySelfCheckHandoff, defaultSelfCheckDeps } =
  await import('./self-check/self-check-apply');
const { raiseDecisionQuestion } = await import('./plan-decision/plan-decision-question');
const { collectOperatorDecisions, hashDecisions, hashText } =
  await import('./plan-decision/operator-decisions');
const { parseQuestionOptionsBlock } = await import('./question-options-parser');
const { reviewQuestion } = await import('./research-criteria-question');
const { computeCriteriaRevision } = await import('../task/task-criteria-revision');
const { scopeTestCriteria } = await import('../intake/criteria-autofix');
const { checkCriteriaRevision } = await import('./question-timeout/criteria-revision-check');

const judged = mock(async (_taskId: number) => ({ newStatus: 'plan_created' as const }));
const autoApprove = { ...(await import('./plan-auto-approve')) };
mock.module('./plan-auto-approve', () => ({ ...autoApprove, maybeAutoApprovePlan: judged }));

const decisionCause = 'plan_decision_conflict_question';
const question = (taskId: number) =>
  db.workflowFile.findUniqueOrThrow({
    where: { taskId_fileType: { taskId, fileType: 'question' } },
  });

async function seedDecision(choice: 'revise' | 'keep' = 'revise') {
  const task = await db.task.create({
    data: {
      title: '一覧を表示する',
      description: '## 決定事項\n- 保存場所は DB にする。',
      status: 'in-progress',
      workflowStatus: 'plan_created',
    },
  });
  const content = '# 計画\nファイルに保存する。';
  const hashes = {
    planHash: hashText(content),
    decisionsHash: hashDecisions(await collectOperatorDecisions(task.id)),
  };
  const plan = await db.workflowFile.create({
    data: { taskId: task.id, fileType: 'plan', content, ...fileDigest(content) },
  });
  expect(
    await raiseDecisionQuestion(task.id, {
      status: 'conflict',
      ...hashes,
      conflicts: [
        {
          kind: 'different_approach',
          decisionId: 'D1',
          decisionQuote: '保存場所は DB',
          planQuote: 'ファイルに保存する',
          reason: '保存先が異なる',
        },
      ],
    }),
  ).toBe(true);
  let file = await question(task.id);
  if (choice === 'keep') {
    const proposed = file.content.replace('"recommended": "revise"', '"recommended": "keep"');
    file = await db.workflowFile.update({
      where: { id: file.id },
      data: { content: proposed, ...fileDigest(proposed) },
    });
  }
  const [pause] = await rows(task.id, decisionCause);
  return { task, plan, file, pause, hashes };
}

test('PD1 の revise は決定を書き換えず、計画担当へ戻す', async () => {
  const { task, file, pause } = await seedDecision();
  const decisions = await collectOperatorDecisions(task.id);
  const options = parseQuestionOptionsBlock(file.content)!.questions[0];
  expect(options).toMatchObject({ id: 'PD1', recommended: 'revise' });
  expect(options.options).toContainEqual(
    expect.objectContaining({ key: 'revise', planImpact: 'approach' }),
  );
  expect(await scan(14)).toMatchObject({ autoAnswered: 0 });
  expect(await scan()).toMatchObject({ autoAnswered: 1, notified: 0 });
  expect((await state(task.id)).workflowStatus).toBe('research_done');
  const revisions = await rows(task.id, 'plan_revision_requested');
  expect(revisions).toHaveLength(1);
  expect(JSON.parse(revisions[0].metadata)).toMatchObject({ source: 'システム（自動採用）' });
  expect(JSON.parse(revisions[0].metadata).instruction).toContain(options.recommendedReason);
  expect(await rows(task.id, 'question_resolved')).toMatchObject([{ actor: 'system' }]);
  expect(JSON.parse((await rows(task.id, adoptedCause))[0].metadata)).toMatchObject({
    pauseTransitionId: pause.id,
  });
  expect(await collectOperatorDecisions(task.id)).toEqual(decisions);
  expect(redispatch).toHaveBeenCalledTimes(1);
});

test('PD1 の keep は人の回答と同じハッシュを記録する', async () => {
  const manual = await seedDecision('keep');
  const automatic = await seedDecision('keep');
  const selections = [{ questionId: 'PD1', selectedKey: 'keep' }];
  await expect(
    applyQuestionAnswerByKind({
      taskId: automatic.task.id,
      actor: 'system',
      selections,
      answer: '続行',
    }),
  ).rejects.toThrow();
  expect(
    (
      await applyQuestionAnswerByKind({
        taskId: manual.task.id,
        actor: 'user',
        selections,
        answer: '続行',
      })
    ).toStatus,
  ).toBe('plan_created');
  expect(await scan()).toMatchObject({ autoAnswered: 1 });
  // Task 1720: a kept plan is judged for approval, or it waits at plan_created for good.
  expect(judged.mock.calls.map(([id]) => id)).toEqual([manual.task.id, automatic.task.id]);
  for (const { task, hashes } of [manual, automatic]) {
    expect((await state(task.id)).workflowStatus).toBe('plan_created');
    const [override] = await rows(task.id, 'plan_decision_override');
    expect(JSON.parse(override.metadata)).toEqual(hashes);
  }
});

test.each(['計画', '決定事項'] as const)(
  '%sの版が変わっていたら PD1 を適用しない',
  async (which) => {
    const { task, plan, file } = await seedDecision();
    const content = '# 入力を差し替えた';
    onBeforeTransaction(() =>
      which === '計画'
        ? db.workflowFile.update({
            where: { id: plan.id },
            data: { content, ...fileDigest(content) },
          })
        : db.task.update({
            where: { id: task.id },
            data: { description: '## 決定事項\n- 保存場所はファイルにする。' },
          }),
    );
    expect(await scan()).toMatchObject({ autoAnswered: 0, notified: 0 });
    expect(await artifact(file.id)).toEqual(file);
    expect(await rows(task.id, adoptedCause)).toHaveLength(0);
    expect((await state(task.id)).workflowStatus).toBe('awaiting_question');
  },
);

test('PD1 の改訂保存の失敗を通知し、同じ質問の再試行を妨げない', async () => {
  const { task, file } = await seedDecision();
  await db.$executeRawUnsafe(
    "CREATE TRIGGER fail_decision_revision BEFORE INSERT ON WorkflowTransition WHEN NEW.cause = 'plan_revision_requested' BEGIN SELECT RAISE(ABORT, '改訂保存失敗'); END",
  );
  try {
    expect(await scan()).toMatchObject({ autoAnswered: 0, notified: 1 });
    expect(await scan(17)).toMatchObject({ autoAnswered: 0, notified: 0 });
    expect(await artifact(file.id)).toEqual(file);
    expect(await notices(task.id, 'plan_decision_apply_failed')).toHaveLength(1);
    expect(await rows(task.id, adoptedCause)).toHaveLength(0);
  } finally {
    await db.$executeRawUnsafe('DROP TRIGGER fail_decision_revision');
  }
  expect(await scan(18)).toMatchObject({ autoAnswered: 1 });
});

test.each([false, true])(
  '完了条件の adopt 後に後続の質問が必要な場合も改訂結果を保つ（%s）',
  async (switchQuestion) => {
    const before = ['一覧が表示される'];
    const proposed = [...before, '0件では空の一覧が表示される'];
    const theme = switchQuestion
      ? await db.theme.create({ data: { name: '開発テーマ', isDevelopment: true } })
      : null;
    const task = await db.task.create({
      data: {
        title: '一覧',
        status: 'in-progress',
        workflowStatus: 'awaiting_question',
        acceptanceCriteria: JSON.stringify(before),
        ...(theme && { themeId: theme.id, workflowMode: 'lightweight' }),
      },
    });
    const content = reviewQuestion(task.title, before, {
      verdict: 'revise',
      findings: [{ index: 0, kind: 'unverifiable', problem: '0件の場面を検証する' }],
      proposed,
    });
    await db.workflowFile.create({
      data: { taskId: task.id, fileType: 'question', content, ...fileDigest(content) },
    });
    const pause = await db.workflowTransition.create({
      data: {
        taskId: task.id,
        fromStatus: 'research_done',
        toStatus: 'awaiting_question',
        actor: 'system',
        cause: 'criteria_review_question',
        metadata: JSON.stringify({
          previousStatus: 'research_done',
          kind: 'execution_continuation',
          proposedCriteria: proposed,
          criteriaRevision: computeCriteriaRevision({
            goals: null,
            constraints: null,
            acceptanceCriteria: JSON.stringify(before),
          }),
          ...(theme && {
            fileFitPending: {
              files: null,
              fileSource: 'none',
              purposeUnreadable: 'no_readable_block',
            },
          }),
        }),
      },
    });
    expect(await scan()).toMatchObject({ autoAnswered: 1 });
    expect(await state(task.id)).toMatchObject({
      workflowStatus: switchQuestion ? 'awaiting_question' : 'research_done',
      acceptanceCriteria: JSON.stringify(proposed),
    });
    const [adoption] = await rows(task.id, adoptedCause);
    expect(JSON.parse(adoption.metadata)).toMatchObject({
      pauseTransitionId: pause.id,
      recommended: [{ questionId: 'criteria', key: 'adopt' }],
    });
    if (switchQuestion) {
      const [next] = await rows(task.id, 'task_fit_file_split_question');
      expect(next.toStatus).toBe('awaiting_question');
      expect(next.id).not.toBe(pause.id);
      expect(adoption.toStatus).toBe('question_timeout');
      expect(await rows(task.id, 'question_resolved')).toHaveLength(1);
    }
  },
);

test('自己点検は A で実装に戻り、同じサイクルの再質問は自由記述なので保留する', async () => {
  const task = await db.task.create({
    data: { title: '一覧', status: 'in-progress', workflowStatus: 'in_progress' },
  });
  const deps = {
    ...defaultSelfCheckDeps(),
    findWorktree: async () => '検証用',
    latestJob: async () => null,
    currentFingerprint: async () => null,
    entryStatus: async () => 'plan_approved',
    resumeRunner: mock(async () => undefined),
  };
  async function handoff() {
    await db.task.update({ where: { id: task.id }, data: { workflowStatus: 'in_progress' } });
    for (const cause of [
      'self_check_hold',
      'phase_completed:implementer',
      'self_check_hold',
      'phase_completed:implementer',
    ]) {
      await db.workflowTransition.create({
        data: {
          taskId: task.id,
          fromStatus: 'in_progress',
          toStatus: 'plan_approved',
          cause,
          actor: 'system',
          createdAt: new Date(),
        },
      });
    }
    expect(await applySelfCheckHandoff(task.id, deps)).toBe('stop');
    return parseQuestionOptionsBlock((await question(task.id)).content)?.questions[0];
  }
  expect(await handoff()).toMatchObject({ recommended: 'A', freeTextRequired: false });
  expect(await scan()).toMatchObject({ autoAnswered: 1 });
  expect((await state(task.id)).workflowStatus).toBe('plan_approved');
  expect(redispatch).toHaveBeenCalledTimes(1);
  const history = await db.workflowTransition.findMany({
    where: { taskId: task.id },
    orderBy: { id: 'desc' },
    take: 3,
  });
  expect(history.map((row) => row.cause)).toEqual([
    adoptedCause,
    'question_resolved',
    'self_check_question',
  ]);
  expect(await handoff()).toMatchObject({ recommended: '', freeTextRequired: true });
  expect(await scan(17)).toMatchObject({ autoAnswered: 0, held: 1 });
  expect((await state(task.id)).autoRunExcluded).toBe(true);
  expect(await rows(task.id, 'question_held_no_recommendation')).toHaveLength(1);
  expect(await rows(task.id, adoptedCause)).toHaveLength(1);
  expect(deps.resumeRunner).not.toHaveBeenCalled();
});

/** A task stopped on the criteria question for an additive rewrite of an unclear purpose. */
async function seedCriteria(withRevision = true) {
  const before = ['一覧が使いやすい'];
  const proposed = [...before, 'バックエンドの全テストが通る'];
  const task = await db.task.create({
    data: {
      title: '一覧',
      status: 'in-progress',
      workflowStatus: 'awaiting_question',
      acceptanceCriteria: JSON.stringify(before),
    },
  });
  const content = reviewQuestion(task.title, before, {
    verdict: 'revise',
    findings: [{ index: null, kind: 'insufficient', problem: '目的に届かない' }],
    proposed,
  });
  await db.workflowFile.create({
    data: { taskId: task.id, fileType: 'question', content, ...fileDigest(content) },
  });
  const pause = await db.workflowTransition.create({
    data: {
      taskId: task.id,
      fromStatus: 'research_done',
      toStatus: 'awaiting_question',
      actor: 'system',
      cause: 'criteria_review_question',
      metadata: JSON.stringify({
        previousStatus: 'research_done',
        kind: 'execution_continuation',
        proposedCriteria: proposed,
        ...(withRevision && { criteriaRevision: computeCriteriaRevision(task) }),
      }),
    },
  });
  return { task, before, proposed, pause };
}

test('目的不明で足すだけの案は時間切れで置き換わる', async () => {
  const { task, proposed } = await seedCriteria();
  expect(scopeTestCriteria(proposed)).not.toEqual(proposed);
  expect(await scan()).toMatchObject({ autoAnswered: 1, held: 0 });
  expect(await state(task.id)).toMatchObject({
    workflowStatus: 'research_done',
    acceptanceCriteria: JSON.stringify(scopeTestCriteria(proposed)),
  });
  expect(await rows(task.id, 'question_resolved')).toHaveLength(1);
});

test.each([
  ['版が変わった', true],
  ['版が無い', false],
])('版が変わった質問と版の無い質問は保留になる（%s）', async (_name, withRevision) => {
  const { task, before } = await seedCriteria(withRevision);
  const edited = JSON.stringify(withRevision ? [...before, '人が足した条件'] : before);
  await db.task.update({ where: { id: task.id }, data: { acceptanceCriteria: edited } });
  // The production entry: the pass checks the version, then holds and notifies via holdQuestionTask.
  const passed = await healStaleQuestionAutoAnswer(new Date(now.getTime() + 16 * 60_000));
  expect(passed).toMatchObject({ autoAnswered: 0, held: 1 });
  expect(await state(task.id)).toMatchObject({
    workflowStatus: 'awaiting_question',
    acceptanceCriteria: edited,
    autoRunExcluded: true,
  });
  const [held] = await rows(task.id, 'question_held_no_recommendation');
  expect(JSON.parse(held.metadata)).toMatchObject({ reason: 'criteria_changed' });
  const [notice] = await notices(task.id, 'question_held');
  expect(notice.message).toContain('質問の後に完了条件が変わった');
  expect(await rows(task.id, adoptedCause)).toHaveLength(0);
  // A second pass neither adopts nor holds again.
  expect(await scan(18)).toMatchObject({ autoAnswered: 0, held: 0 });
  expect(await rows(task.id, 'question_held_no_recommendation')).toHaveLength(1);
});

test('完了条件を読み取れなければ採用も保留も決めない', async () => {
  const { pause, task } = await seedCriteria();
  const block = parseQuestionOptionsBlock((await question(task.id)).content)!;
  const failing = { task: { findUnique: () => Promise.reject(Error('DB を読み取れない')) } };
  await expect(
    checkCriteriaRevision(failing, task.id, pause, { action: 'adopt', block }),
  ).rejects.toThrow('DB を読み取れない');
});

test('読んだ後に条件が変わった自動回答は拒否される', async () => {
  const { task, before } = await seedCriteria();
  const file = await question(task.id);
  const read = await state(task.id);
  const edited = JSON.stringify([...before, '人が足した条件']);
  await db.task.update({
    where: { id: task.id },
    data: { acceptanceCriteria: edited, updatedAt: new Date(read.updatedAt.getTime() + 1000) },
  });
  await expect(
    applyQuestionAnswerByKind({
      taskId: task.id,
      actor: 'system',
      answer: '推奨を採用',
      sourceLabel: 'auto_recommended',
      selections: [{ questionId: 'criteria', selectedKey: 'adopt' }],
      autoAnswer: {
        questionFileId: file.id,
        questionSha256: file.sha256,
        questionUpdatedAt: file.updatedAt,
        taskUpdatedAt: read.updatedAt,
      },
    }),
  ).rejects.toThrow();
  expect((await state(task.id)).acceptanceCriteria).toBe(edited);
  expect(await scan()).toMatchObject({ autoAnswered: 0, held: 1 });
  expect((await state(task.id)).acceptanceCriteria).toBe(edited);
});
