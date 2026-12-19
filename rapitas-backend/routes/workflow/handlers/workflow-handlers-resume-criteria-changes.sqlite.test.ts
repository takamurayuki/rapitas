/**
 * workflow-handlers-resume-criteria-changes.sqlite.test
 *
 * Tasks 2059/2065: a person's answer with `criteriaChanges` rewrites the completion
 * criteria and an unattended one never does — through the production entries, on
 * a real SQLite database.
 */
import { describe, expect, test } from 'bun:test';
import {
  adoptedCause,
  db,
  fileDigest,
  healStaleQuestionAutoAnswer,
  notifiedCause,
  now,
  onBeforeTransaction,
  rows,
  scan,
  state,
} from '../../../services/workflow/workflow-reconciler-question-auto-answer-file-split.fixtures';

const { handleAnswerWorkflowQuestion } = await import('./workflow-handlers-resume');
const { applyQuestionAnswerByKind } = await import('./workflow-handlers-resume-dispatch');
const { adoptRecommendedAnswer } = await import('./file-save/plan-question-auto-adopt');
const { annotateHeavyQuestionForHuman } = await import('./file-save/plan-question-budget-gate');
const { scopeTestCriteria } = await import('../../../services/intake/criteria-autofix');

const BEFORE = ['一覧が表示される', '別の id で登録できる'];
const TO = '同じ id で登録できる';
const AFTER = [BEFORE[0], TO];
const CHANGES = [{ from: BEFORE[1], to: TO }];

type Option = Record<string, unknown>;
const changing: Option = { planImpact: 'criteria', planRevision: true, criteriaChanges: CHANGES };

async function seed(
  option: Option,
  opts: { criteria?: string[]; kind?: string; workflowStatus?: string } = {},
) {
  const task = await db.task.create({
    data: {
      title: '科目の編集',
      status: 'in-progress',
      workflowStatus: 'awaiting_question',
      acceptanceCriteria: JSON.stringify(opts.criteria ?? BEFORE),
    },
  });
  const block = {
    questions: [
      {
        id: 'Q1',
        summary: '編集の入口',
        options: [
          { key: 'A', label: '入口を変える', consequence: '条件も変わる', ...option },
          { key: 'B', label: 'このまま進める', planImpact: 'none' },
        ],
        freeTextRequired: false,
        freeTextReason: null,
        recommended: 'A',
        recommendedReason: '計画のとおり',
      },
    ],
  };
  const content = `# 質問\n\n\`\`\`json:options\n${JSON.stringify(block)}\n\`\`\`\n`;
  const file = await db.workflowFile.create({
    data: {
      taskId: task.id,
      fileType: 'question',
      content,
      ...fileDigest(content),
      updatedAt: now,
    },
  });
  await db.workflowTransition.create({
    data: {
      taskId: task.id,
      fromStatus: 'in_progress',
      toStatus: 'awaiting_question',
      actor: 'agent',
      cause: 'file_saved:question',
      createdAt: now,
      metadata: JSON.stringify({
        previousStatus: 'in_progress',
        kind: opts.kind ?? 'execution_continuation',
      }),
    },
  });
  return { task, file, content };
}

const criteriaOf = async (id: number) =>
  JSON.parse((await state(id)).acceptanceCriteria ?? '[]') as string[];
const changeRecords = (taskId: number) =>
  db.activityLog.count({ where: { taskId, action: 'acceptance_criteria_changed' } });
const answer = (taskId: number, body: Record<string, unknown> = {}) =>
  handleAnswerWorkflowQuestion({
    params: { taskId: String(taskId) },
    body: { answer: '選択: A', selections: [{ questionId: 'Q1', selectedKey: 'A' }], ...body },
    set: {},
    headers: { 'x-rapitas-source': 'ui' },
  });
const dispatch = (taskId: number, actor: 'user' | 'system', requireThemeRunning?: true) =>
  applyQuestionAnswerByKind({
    taskId,
    actor,
    answer: '選択: A',
    selections: [{ questionId: 'Q1', selectedKey: 'A' }],
    ...(requireThemeRunning && { requireThemeRunning }),
  });
const revisionMetadata = async (taskId: number) =>
  JSON.parse((await rows(taskId, 'plan_revision_requested'))[0].metadata);

describe('人の回答', () => {
  test('人の回答で該当の行が to に置き換わる', async () => {
    const { task } = await seed(changing);
    const result = await answer(task.id);
    expect(await criteriaOf(task.id)).toEqual(AFTER);
    expect(result).toMatchObject({
      resolvedKind: 'plan_revision',
      criteriaRewrite: { applied: true, changes: CHANGES },
    });
    expect((await revisionMetadata(task.id)).criteriaRewrite).toMatchObject({ applied: true });
    expect(await changeRecords(task.id)).toBe(1);
  });

  test('planImpact が none なら条件を置き換えて実装を再開する', async () => {
    const { task } = await seed({ planImpact: 'none', criteriaChanges: CHANGES });
    const result = await answer(task.id);
    expect(result.resolvedKind).toBe('execution_continuation');
    expect(await criteriaOf(task.id)).toEqual(AFTER);
  });

  test.each([
    ['from が無い', { ...changing, criteriaChanges: [{ from: '無い条件', to: TO }] }, BEFORE],
    ['不正な形', { ...changing, criteriaChanges: [] }, BEFORE],
    ['条件が0件', changing, []],
  ])('%s 人の回答は条件を変えず、書き換えられなかったことを返す', async (_, option, criteria) => {
    const { task } = await seed(option, { criteria });
    const result = await answer(task.id);
    expect(result.criteriaRewrite).toMatchObject({ applied: false });
    expect(await criteriaOf(task.id)).toEqual(criteria);
    expect((await revisionMetadata(task.id)).criteriaRewrite).toMatchObject({ applied: false });
    expect(await changeRecords(task.id)).toBe(0);
  });

  test('criteriaChanges の無い回答の応答には項目が無い', async () => {
    const { task } = await seed({ planImpact: 'none' });
    const result = await answer(task.id);
    expect(result).not.toHaveProperty('criteriaRewrite');
    expect(await criteriaOf(task.id)).toEqual(BEFORE);
  });

  test('自由回答は条件を変えない', async () => {
    const { task } = await seed(changing);
    const result = await answer(task.id, { selections: undefined });
    expect(result).not.toHaveProperty('criteriaRewrite');
    expect(await criteriaOf(task.id)).toEqual(BEFORE);
  });

  test('二重の回答は1回だけ置き換える', async () => {
    const { task } = await seed({ planImpact: 'none', criteriaChanges: CHANGES });
    await answer(task.id);
    await expect(answer(task.id)).rejects.toMatchObject({ code: 'question_already_answered' });
    expect(await changeRecords(task.id)).toBe(1);
  });

  test('spec_change でも置き換える', async () => {
    const { task } = await seed(changing, { kind: 'spec_change' });
    await answer(task.id);
    expect((await state(task.id)).workflowStatus).toBe('draft');
    expect(await criteriaOf(task.id)).toEqual(AFTER);
  });

  test('保存値が範囲を限った文になる', async () => {
    const whole = 'バックエンドの全テストが通る';
    const scoped = scopeTestCriteria([whole]);
    expect(scoped).not.toEqual([whole]);
    const { task } = await seed({
      planImpact: 'none',
      criteriaChanges: [{ from: BEFORE[1], to: whole }],
    });
    await answer(task.id);
    expect(await criteriaOf(task.id)).toEqual([BEFORE[0], ...scoped]);
  });
});

describe('書き込み拒否の扱い', () => {
  // The revision is read before the slot claim. `requireThemeRunning` makes the claim run in a
  // transaction, and the hook fires right before it — between the read and the write.
  const interfere = (taskId: number, data: Record<string, unknown>) =>
    onBeforeTransaction(() => db.task.update({ where: { id: taskId }, data }));

  test.each([
    ['版の競合', { acceptanceCriteria: JSON.stringify([...BEFORE, '追加']) }],
    ['審査ロック', { juryRunId: 1 }],
  ])('%s: 人には失敗を返し、条件を書かない', async (_, data) => {
    const { task } = await seed({ planImpact: 'none', criteriaChanges: CHANGES });
    interfere(task.id, data);
    const result = await dispatch(task.id, 'user', true);
    expect(result.criteriaRewrite).toMatchObject({ applied: false, reason: 'write_refused' });
    expect(await criteriaOf(task.id)).not.toContain(TO);
  });

  test('system の回答は from が在っても条件を書き換えない', async () => {
    const { task } = await seed(changing);
    await expect(dispatch(task.id, 'system')).rejects.toMatchObject({
      code: 'criteria_change_unapplicable',
    });
    expect(await criteriaOf(task.id)).toEqual(BEFORE);
    expect((await state(task.id)).workflowStatus).toBe('awaiting_question');
    expect(await changeRecords(task.id)).toBe(0);
  });

  test('条件の読み取りに失敗したら何も書かず、次の回答で置き換わる', async () => {
    const { task } = await seed(changing);
    // Only the rewrite's read asks for the jury lock together with the criteria columns.
    const real = db.task;
    let failed = 0;
    Object.defineProperty(db, 'task', {
      configurable: true,
      value: new Proxy(real, {
        get(target, key) {
          if (key !== 'findUnique') return Reflect.get(target, key);
          return (args: Parameters<typeof real.findUnique>[0]) => {
            if (!args.select?.juryRunId || !args.select.goals) return target.findUnique(args);
            failed++;
            return Promise.reject(new Error('DB を読み取れない'));
          };
        },
      }),
    });
    try {
      await expect(answer(task.id)).rejects.toThrow('DB を読み取れない');
    } finally {
      Object.defineProperty(db, 'task', { configurable: true, value: real });
    }
    expect(failed).toBe(1);
    expect((await state(task.id)).workflowStatus).toBe('awaiting_question');
    expect(await criteriaOf(task.id)).toEqual(BEFORE);
    await answer(task.id);
    expect(await criteriaOf(task.id)).toEqual(AFTER);
  });

  test('読んだ後の条件変更を断る', async () => {
    const { task } = await seed(changing);
    const edited = [BEFORE[0]];
    await db.task.update({
      where: { id: task.id },
      data: { acceptanceCriteria: JSON.stringify(edited) },
    });
    await expect(dispatch(task.id, 'system')).rejects.toMatchObject({
      code: 'criteria_change_unapplicable',
    });
    expect(await criteriaOf(task.id)).toEqual(edited);
    expect((await state(task.id)).workflowStatus).toBe('awaiting_question');
  });
});

describe('時間切れの自動採用', () => {
  test('時間切れでは採用せず、人の回答で置き換える', async () => {
    const { task, content } = await seed(changing);
    expect(await scan()).toMatchObject({ autoAnswered: 0, notified: 1 });
    expect(await scan(18)).toMatchObject({ autoAnswered: 0, notified: 0 });
    expect(await criteriaOf(task.id)).toEqual(BEFORE);
    expect((await state(task.id)).workflowStatus).toBe('awaiting_question');
    expect(await rows(task.id, notifiedCause)).toHaveLength(1);
    expect(await rows(task.id, adoptedCause)).toHaveLength(0);
    expect(await rows(task.id, 'plan_revision_requested')).toHaveLength(0);
    const file = await db.workflowFile.findFirstOrThrow({ where: { taskId: task.id } });
    expect(file.content).toBe(content);
    await answer(task.id);
    expect(await criteriaOf(task.id)).toEqual(AFTER);
    expect(await changeRecords(task.id)).toBe(1);
  });

  test.each([
    ['from が無い', { ...changing, criteriaChanges: [{ from: '無い条件', to: TO }] }],
    ['不正な形', { ...changing, criteriaChanges: null }],
    ['criteria で criteriaChanges が無い', { planImpact: 'criteria' }],
    [
      '置換済み',
      { planImpact: 'none', criteriaChanges: [{ from: '置換前の条件', to: BEFORE[1] }] },
    ],
  ])('%s 推奨は採用せず一度だけ通知する', async (_, option) => {
    const { task } = await seed(option);
    expect(await scan()).toMatchObject({ autoAnswered: 0, notified: 1 });
    expect(await scan(18)).toMatchObject({ autoAnswered: 0, notified: 0 });
    expect(await criteriaOf(task.id)).toEqual(BEFORE);
    expect((await state(task.id)).workflowStatus).toBe('awaiting_question');
    expect(await rows(task.id, notifiedCause)).toHaveLength(1);
  });

  test('criteriaChanges の無い none の推奨はこれまでどおり採用し、条件を変えない', async () => {
    const { task } = await seed({ planImpact: 'none' });
    const passed = await healStaleQuestionAutoAnswer(new Date(now.getTime() + 16 * 60_000));
    expect(passed).toMatchObject({ autoAnswered: 1 });
    expect(await criteriaOf(task.id)).toEqual(BEFORE);
    expect(await changeRecords(task.id)).toBe(0);
  });

  test('to が重い推奨は自動で採用しない', async () => {
    const heavy = [{ from: BEFORE[1], to: 'テーブルに列を追加する' }];
    const { task, content } = await seed({ ...changing, criteriaChanges: heavy });
    expect(await scan()).toMatchObject({ autoAnswered: 0, notified: 1 });
    expect(await criteriaOf(task.id)).toEqual(BEFORE);
    // The budget gate asks the same judge when the round is saved.
    await db.workflowTransition.createMany({
      data: Array.from({ length: 5 }, () => ({
        taskId: task.id,
        fromStatus: 'plan_approved',
        toStatus: 'awaiting_question',
        actor: 'agent',
        cause: 'file_saved:question',
      })),
    });
    expect(await annotateHeavyQuestionForHuman(task.id, content, 'plan_approved')).toContain(
      'rapitas:human-hold',
    );
  });
});

describe('質問の上限の採用', () => {
  test('質問上限の採用は from 欠落を採用せず、次の巡回が一度通知する', async () => {
    const option = { ...changing, criteriaChanges: [{ from: '無い条件', to: TO }] };
    const { task, content } = await seed(option);
    expect(await adoptRecommendedAnswer(task.id)).toBe(false);
    const file = await db.workflowFile.findFirstOrThrow({ where: { taskId: task.id } });
    expect(file.content).toBe(content);
    expect(await scan()).toMatchObject({ autoAnswered: 0, notified: 1 });
    expect(await criteriaOf(task.id)).toEqual(BEFORE);
  });

  test('質問上限の採用は from が在っても条件を変えない', async () => {
    const { task, content } = await seed(changing);
    expect(await adoptRecommendedAnswer(task.id)).toBe(false);
    const file = await db.workflowFile.findFirstOrThrow({ where: { taskId: task.id } });
    expect(file.content).toBe(content);
    expect(await criteriaOf(task.id)).toEqual(BEFORE);
    expect((await state(task.id)).workflowStatus).toBe('awaiting_question');
    expect(await changeRecords(task.id)).toBe(0);
  });

  test('判定のあとに再保存された criteriaChanges は、上限の採用でも書き換えない', async () => {
    const { task, content } = await seed({ planImpact: 'none' });
    const resaved = content.replace(
      '"planImpact":"none"',
      `"planImpact":"none","criteriaChanges":${JSON.stringify(CHANGES)}`,
    );
    // Swap the question right after the judge passed and its note was written.
    const real = db.workflowFile;
    let swapped = false;
    Object.defineProperty(db, 'workflowFile', {
      configurable: true,
      value: new Proxy(real, {
        get(target, key) {
          if (key !== 'findUnique') return Reflect.get(target, key);
          return async (args: Parameters<typeof real.findUnique>[0]) => {
            const row = await target.findFirst({
              where: { taskId: task.id, fileType: 'question' },
            });
            if (!swapped && row?.content.includes('## 自動採用')) {
              swapped = true;
              await target.update({
                where: { id: row.id },
                data: { content: resaved, ...fileDigest(resaved) },
              });
            }
            return target.findUnique(args);
          };
        },
      }),
    });
    try {
      await expect(adoptRecommendedAnswer(task.id)).rejects.toMatchObject({
        code: 'criteria_change_unapplicable',
      });
    } finally {
      Object.defineProperty(db, 'workflowFile', { configurable: true, value: real });
    }
    expect(swapped).toBe(true);
    expect(await criteriaOf(task.id)).toEqual(BEFORE);
    expect((await state(task.id)).workflowStatus).toBe('awaiting_question');
  });
});
