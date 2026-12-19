/**
 * question-timeout-classify.test
 *
 * One case per branch of classifyStaleQuestion, plus the mixed cases of d3
 * (task 1654).
 */
import { describe, test, expect } from 'bun:test';
import { classifyStaleQuestion, MAX_AUTO_ADOPTIONS_PER_TASK } from './question-timeout-classify';

type Q = Record<string, unknown>;

function md(questions: Q[], prose = '# 確認\n\n'): string {
  return `${prose}\`\`\`json:options\n${JSON.stringify({ questions })}\n\`\`\``;
}

const OK_Q: Q = {
  id: 'Q1',
  summary: '進め方',
  options: [
    { key: 'A', label: '小さく直す', consequence: '1ファイル' },
    { key: 'B', label: '大きく直す' },
  ],
  freeTextRequired: false,
  recommended: 'A',
  recommendedReason: 'plan.md §設計判断の根拠 のとおり最小の変更で足りる',
};
const NO_REC_Q: Q = { ...OK_Q, id: 'Q2', recommended: '', recommendedReason: '' };
const FREE_Q: Q = {
  id: 'Q3',
  summary: 'APIキー',
  options: [],
  freeTextRequired: true,
  freeTextReason: '秘匿情報',
};

const base = { themeAutoRunStopped: false, adoptedCount: 0, overrideHold: false };
const classify = (
  content: string,
  over: Partial<Parameters<typeof classifyStaleQuestion>[0]> = {},
) => classifyStaleQuestion({ content, ...base, ...over });

describe('ファイル件数の質問の時間切れ分類', () => {
  const keep = { key: 'keep', label: '分けずに進める', planImpact: 'none' };
  const split = { key: 'split', label: '分ける', planImpact: 'approach' };
  const revise = { key: 'revise', label: '見直す', planImpact: 'approach' };
  const parts = ['前半', '後半'].map((title, i) => ({
    title,
    scope: title,
    files: [`src/${i}.ts`],
    acceptanceCriteria: [title],
    dependsOn: [],
    purposeIds: [],
  }));
  const question = {
    ...OK_Q,
    id: 'file_split',
    options: [keep, split, revise],
    recommended: 'keep',
  };
  const pauseFor = (
    stage: string,
    previousStatus: string,
    fromStatus = previousStatus,
    proposed = parts,
  ) => ({
    id: 1,
    cause: 'task_fit_file_split_question',
    fromStatus,
    metadata: JSON.stringify({ previousStatus, fileSplit: { stage, parts: proposed } }),
  });
  const pause = pauseFor('plan', 'plan_created');

  test.each([pause, pauseFor('research', 'research_done')])(
    '$fromStatus へ戻る keep を採用する',
    (stop) => {
      expect(classify(md([question]), { pause: stop })).toMatchObject({
        action: 'adopt',
        dedicated: { kind: 'file_split', choice: 'keep' },
      });
    },
  );

  test.each([
    ['split', split, pause],
    ['revise', revise, pauseFor('plan', 'plan_created', 'plan_created', [])],
  ] as const)('提示されている %s の推奨を採用する', (choice, option, stop) => {
    expect(
      classify(md([{ ...question, options: [keep, option], recommended: choice }]), {
        pause: stop,
      }),
    ).toMatchObject({ action: 'adopt', dedicated: { kind: 'file_split', choice } });
  });

  test.each([
    [
      '分割案の不足',
      [{ ...question, recommended: 'split' }],
      pauseFor('plan', 'plan_created', 'plan_created', []),
    ],
    ['提示条件の異なる revise', [{ ...question, recommended: 'revise' }], pause],
    ['重複キー', [{ ...question, options: [keep, keep] }], pause],
    ['別の問いが併存', [question, OK_Q], pause],
    ['専用の停止記録なし', [question], { ...pause, cause: 'file_saved:question' }],
    ['停止メタデータの欠落', [question], { ...pause, metadata: '{}' }],
    ['停止前の段階が不一致', [question], pauseFor('plan', 'plan_created', 'research_done')],
    ['メタデータ内の段階が不一致', [question], pauseFor('research', 'plan_created')],
  ] as const)('%s は待ち通知', (_label, questions, stop) => {
    expect(classify(md([...questions]), { pause: stop })).toEqual({
      action: 'notify',
      reason: 'file_split_human_required',
    });
  });

  test('印、保護パス、推奨なしの通常分類を保つ', () => {
    const marked = { ...question, options: [{ ...keep, requiresOperatorAction: true }] };
    expect(classify(md([marked]), { pause })).toEqual({ action: 'notify', reason: 'marked' });
    expect(
      classify(md([question], 'prisma/schema/workflow.prisma の判断\n'), { pause }),
    ).toMatchObject({ action: 'notify', reason: 'protected_path' });
    expect(classify(md([{ ...question, recommended: '' }]), { pause })).toEqual({
      action: 'hold',
      reason: 'no_recommendation',
    });
  });
});

describe('classifyStaleQuestion', () => {
  test('adopts an eligible question', () => {
    const d = classify(md([OK_Q]));
    expect(d.action).toBe('adopt');
  });

  test('a stopped theme only notifies, even for an eligible question', () => {
    expect(classify(md([OK_Q]), { themeAutoRunStopped: true })).toEqual({
      action: 'notify',
      reason: 'theme_stopped',
    });
  });

  test('a protected path in the body notifies', () => {
    const d = classify(md([OK_Q], '# 確認\n\n`.github/workflows/ci.yml` を変更してよいか\n\n'));
    expect(d).toMatchObject({ action: 'notify', reason: 'protected_path' });
  });

  test('prisma/schema/ in the body notifies', () => {
    const d = classify(md([OK_Q], '# 確認\n\n`prisma/schema/task.prisma` に列を足すか\n\n'));
    expect(d).toMatchObject({ action: 'notify', reason: 'protected_path' });
  });

  test('a missing or broken json:options block holds as unparsable', () => {
    expect(classify('# 確認\n\nどうしますか')).toEqual({ action: 'hold', reason: 'unparsable' });
    expect(classify('```json:options\n{broken\n```')).toEqual({
      action: 'hold',
      reason: 'unparsable',
    });
  });

  test('freeTextRequired holds', () => {
    expect(classify(md([OK_Q, FREE_Q]))).toEqual({ action: 'hold', reason: 'free_text' });
  });

  test('no recommendation holds; so does a recommended key that is not an option', () => {
    expect(classify(md([OK_Q, NO_REC_Q]))).toEqual({ action: 'hold', reason: 'no_recommendation' });
    expect(classify(md([{ ...OK_Q, recommended: 'Z' }]))).toEqual({
      action: 'hold',
      reason: 'no_recommendation',
    });
  });

  test.each([
    ['requiresOperatorAction', { requiresOperatorAction: true }],
    ['mutatesGate', { mutatesGate: true }],
    ['planRevision', { planRevision: true }],
    ['planImpact criteria', { planImpact: 'criteria' }],
    ['planImpact approach', { planImpact: 'approach' }],
  ])('a recommendation marked %s notifies', (_name, flag) => {
    const q = { ...OK_Q, options: [{ key: 'A', label: '推奨', ...flag }] };
    expect(classify(md([q]))).toEqual({ action: 'notify', reason: 'marked' });
  });

  test('planImpact none is adoptable', () => {
    const q = { ...OK_Q, options: [{ key: 'A', label: '推奨', planImpact: 'none' }] };
    expect(classify(md([q])).action).toBe('adopt');
  });

  test('an empty recommendedReason notifies', () => {
    expect(classify(md([{ ...OK_Q, recommendedReason: '  ' }]))).toEqual({
      action: 'notify',
      reason: 'no_reason',
    });
  });

  test('the adoption cap holds at 5, not at 4', () => {
    expect(classify(md([OK_Q]), { adoptedCount: MAX_AUTO_ADOPTIONS_PER_TASK - 1 }).action).toBe(
      'adopt',
    );
    expect(classify(md([OK_Q]), { adoptedCount: MAX_AUTO_ADOPTIONS_PER_TASK })).toEqual({
      action: 'hold',
      reason: 'auto_adopt_cap',
    });
  });

  test('an override-only gate notifies', () => {
    expect(classify(md([OK_Q]), { overrideHold: true })).toEqual({
      action: 'notify',
      reason: 'override_hold',
    });
  });

  test('mixed: protected path with no recommendation waits and notifies (d3)', () => {
    const d = classify(md([NO_REC_Q], '# 確認\n\n`.husky/pre-commit` を直すか\n\n'));
    expect(d).toMatchObject({ action: 'notify', reason: 'protected_path' });
  });

  test('mixed: a marked recommendation with a no-recommendation question holds (d3)', () => {
    const marked = { ...OK_Q, options: [{ key: 'A', label: '推奨', mutatesGate: true }] };
    expect(classify(md([marked, NO_REC_Q]))).toEqual({
      action: 'hold',
      reason: 'no_recommendation',
    });
  });
});

// F1 (task 1654 bounce): a question asks whether a path may be touched, so the
// WHOLE body and every option string count — not only a changed-files section.
describe('classifyStaleQuestion — protected paths anywhere in the question (F1)', () => {
  test('a schema question outside a changed-files section still notifies', () => {
    const prose =
      '# 質問\nprisma/schema/task.prisma に列を足してよいか\n\n## 変更ファイル\n- src/safe.ts\n\n';
    expect(classify(md([OK_Q], prose))).toMatchObject({
      action: 'notify',
      reason: 'protected_path',
    });
  });

  test('a protected path in an option consequence notifies', () => {
    const q = {
      ...OK_Q,
      options: [{ key: 'A', label: '直す', consequence: '.github/workflows/ci.yml を書き換える' }],
    };
    expect(classify(md([q]))).toMatchObject({ action: 'notify', reason: 'protected_path' });
  });

  test('a JSON-escaped protected path in an option label notifies', () => {
    const q = {
      ...OK_Q,
      // Backslashes in the value become `\\` inside the json:options text.
      options: [{ key: 'A', label: String.raw`services\agents\verification\x.ts を直す` }],
    };
    expect(classify(md([q]))).toMatchObject({ action: 'notify', reason: 'protected_path' });
  });

  test('a negated mention ("is not changed") still notifies', () => {
    const prose = '# 確認\n\n`prisma/schema/` は変更しない\n\n';
    expect(classify(md([OK_Q], prose))).toMatchObject({
      action: 'notify',
      reason: 'protected_path',
    });
  });

  test('an unprotected path alone is adopted', () => {
    const prose = '# 確認\n\n`rapitas-backend/services/task/foo.ts` を直してよいか\n\n';
    expect(classify(md([OK_Q], prose)).action).toBe('adopt');
  });
});

describe('classifyStaleQuestion — Markdown bold is not a glob (task 2057)', () => {
  test('太字の見出しだけの質問は protected_path にならず採用する', () => {
    const prose = '# 質問\n\n- **plan.md の該当箇所**: 既存機能チェック\n\n';
    expect(classify(md([OK_Q], prose)).action).toBe('adopt');
  });

  test('選択肢の consequence の保護パスは通知する', () => {
    const q = {
      ...OK_Q,
      options: [{ key: 'A', label: '直す', consequence: 'services/agents/verification/x.ts' }],
    };
    expect(classify(md([q]))).toMatchObject({ action: 'notify', reason: 'protected_path' });
  });
});

// Task 2065: a recommendation that rewrites the completion criteria waits for a person.
describe('criteriaChanges の時間切れ分類', () => {
  const changes = [{ from: '旧条件', to: '新条件' }];
  const rec = (option: Q) =>
    md([
      {
        ...OK_Q,
        options: [
          { key: 'A', label: '直す', ...option },
          { key: 'B', label: 'x' },
        ],
      },
    ]);
  const rewriting = rec({ planImpact: 'criteria', planRevision: true, criteriaChanges: changes });
  const current = { acceptanceCriteria: ['旧条件'] };
  const marked = { action: 'notify', reason: 'marked' } as const;

  test('planImpact が none でも criteriaChanges の推奨は通知する', () => {
    const content = rec({ planImpact: 'none', criteriaChanges: changes });
    expect(classify(content, current)).toEqual(marked);
  });

  test('criteria と planRevision を持つ criteriaChanges の推奨は通知する', () => {
    expect(classify(rewriting, current)).toEqual(marked);
    expect(classify(rewriting)).toEqual(marked);
  });

  test('criteria で criteriaChanges が無ければ通知する', () => {
    expect(classify(rec({ planImpact: 'criteria' }), current)).toEqual(marked);
  });

  test('planRevision のみの推奨は通知する', () => {
    expect(classify(rec({ planRevision: true }), current)).toEqual(marked);
  });

  test('印も criteriaChanges も無い推奨は採用する', () => {
    expect(classify(rec({}), current).action).toBe('adopt');
  });

  test.each(['mutatesGate', 'requiresOperatorAction'])(
    '%s は criteriaChanges があっても通知する',
    (flag) => {
      const content = rec({ criteriaChanges: changes, [flag]: true });
      expect(classify(content, current)).toEqual(marked);
    },
  );

  test('上限に達していても criteriaChanges は通知する', () => {
    expect(classify(rewriting, { ...current, adoptedCount: MAX_AUTO_ADOPTIONS_PER_TASK })).toEqual(
      marked,
    );
  });
});
