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
const classify = (content: string, over: Partial<typeof base> = {}) =>
  classifyStaleQuestion({ content, ...base, ...over });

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
