/**
 * recommendation-guard tests
 *
 * The five boundary rows of "a draft that leaves the recommendation" (settled by
 * the pure function), and the instruction the model is given, through the
 * production entry `answerQuestionWithEvidence` with the model replaced.
 */
import { describe, expect, test } from 'bun:test';
import type { ParsedQuestionBlock } from '../../workflow/question-options-parser';
import { answerQuestionWithEvidence } from './answer-question';
import { loadOperationalFacts } from '../operational-facts-source';
import { buildSystemPrompt, parseChoices, type ChoiceSelection } from './choice-format';
import {
  buildDeviationProcedureSection,
  settleDraftAgainstRecommendation,
} from './recommendation-guard';

const q = (id: string, recommended: string, recommendedReason = '推奨の理由') => ({
  id,
  summary: `要約 ${id}`,
  options: [
    { key: 'A', label: '案A' },
    { key: 'B', label: '案B' },
  ],
  freeTextRequired: false,
  recommended,
  recommendedReason,
});

const block = (...questions: ReturnType<typeof q>[]) =>
  ({ questions }) as unknown as ParsedQuestionBlock;

const pick = (questionId: string, selectedKey: string, source?: unknown): ChoiceSelection => ({
  questionId,
  selectedKey,
  reason: `理由 ${selectedKey}`,
  ...(source === undefined ? {} : { source }),
});

describe('settleDraftAgainstRecommendation', () => {
  test('settle: 推奨と同じ選択は変更しない', () => {
    const r = settleDraftAgainstRecommendation({
      block: block(q('Q1', 'A')),
      selections: [pick('Q1', 'A')],
    });
    expect(r.selections).toEqual([{ questionId: 'Q1', selectedKey: 'A', reason: '理由 A' }]);
    expect(r.sources).toEqual([]);
    expect(r.replacements).toEqual([]);
  });

  test('settle: 出どころありの外れは維持して記録する', () => {
    const source = { kind: 'task', quote: 'タスク本文の一文' };
    const r = settleDraftAgainstRecommendation({
      block: block(q('Q1', 'A')),
      selections: [pick('Q1', 'B', source)],
    });
    expect(r.selections.map((s) => s.selectedKey)).toEqual(['B']);
    expect(r.sources).toEqual([{ questionId: 'Q1', kind: 'task', quote: 'タスク本文の一文' }]);
    expect(r.replacements).toEqual([]);
  });

  test('settle: quote が空の外れは推奨に置き換える', () => {
    for (const quote of ['', '   \n']) {
      const r = settleDraftAgainstRecommendation({
        block: block(q('Q1', 'A')),
        selections: [pick('Q1', 'B', { kind: 'lesson', quote })],
      });
      expect(r.selections[0].selectedKey).toBe('A');
      expect(r.selections[0].reason).toBe('推奨の理由');
      expect(r.sources).toEqual([]);
      expect(r.replacements).toEqual([
        { questionId: 'Q1', fromKey: 'B', fromReason: '理由 B', toKey: 'A', cause: 'empty_quote' },
      ]);
    }
  });

  test('settle: 不正な kind と欠落は推奨に置き換える', () => {
    const cases: [unknown, string][] = [
      [{ kind: 'memory', quote: '引用' }, 'invalid_kind'],
      [{ quote: '引用' }, 'invalid_kind'],
      [{ kind: 'task', quote: 3 }, 'empty_quote'],
      ['task', 'source_missing'],
      [undefined, 'source_missing'],
    ];
    for (const [source, cause] of cases) {
      const r = settleDraftAgainstRecommendation({
        block: block(q('Q1', 'A')),
        selections: [pick('Q1', 'B', source)],
      });
      expect(r.selections[0].selectedKey).toBe('A');
      expect(r.replacements.map((x) => x.cause)).toEqual([cause]);
    }
  });

  test('settle: kind は完全一致のみ有効', () => {
    const r = settleDraftAgainstRecommendation({
      block: block(q('Q1', 'A')),
      selections: [pick('Q1', 'B', { kind: 'Task', quote: '引用' })],
    });
    expect(r.selections[0].selectedKey).toBe('A');
    expect(r.replacements[0].cause).toBe('invalid_kind');
  });

  test('settle: 推奨なしは変更しない', () => {
    // 空、null、未設定、選択肢にないキー、小文字違いのキーは、どれも推奨なしとして扱う。
    for (const rec of ['', 'Z', 'a', null, undefined]) {
      const r = settleDraftAgainstRecommendation({
        block: block(q('Q1', rec as unknown as string)),
        selections: [pick('Q1', 'B')],
      });
      expect(r.selections[0].selectedKey).toBe('B');
      expect(r.sources).toEqual([]);
      expect(r.replacements).toEqual([]);
    }
  });

  test('settle: 複数問は問いごとに判定する', () => {
    const r = settleDraftAgainstRecommendation({
      block: block(q('Q1', 'A'), q('Q2', 'A'), q('Q3', 'A')),
      selections: [
        pick('Q1', 'B', { kind: 'question', quote: '質問の一文' }),
        pick('Q2', 'B'),
        pick('Q3', 'A'),
      ],
    });
    expect(r.selections.map((s) => s.selectedKey)).toEqual(['B', 'A', 'A']);
    expect(r.sources.map((s) => s.questionId)).toEqual(['Q1']);
    expect(r.replacements.map((s) => s.questionId)).toEqual(['Q2']);
  });

  test('settle: 事実が読めないときも下書きは今と同じ材料で作られ理由が残る', async () => {
    // 事実の読み手が例外を投げる: 理由は unavailable に残り、下書きは事実なしで作られる。
    const facts = await loadOperationalFacts(async () => {
      throw new Error('boom');
    });
    expect(facts.status).toBe('unavailable');
    const guard = { facts: facts.status === 'ok' ? facts.text : null };
    const b = block(q('Q1', 'A'));
    let seen = '';
    const answer = await answerQuestionWithEvidence({
      questionMarkdown: [
        '# 質問',
        '```json:options',
        JSON.stringify({ questions: [q('Q1', 'A')] }),
        '```',
      ].join('\n'),
      useKnowledge: false,
      lessonsReader: async () => ({ status: 'ok' as const, text: '教訓', headings: [] }),
      shadowGuard: guard,
      chooser: async ({ systemPrompt }) => {
        seen = systemPrompt;
        return JSON.stringify({
          selections: [{ questionId: 'Q1', selectedKey: 'B', reason: 'r' }],
        });
      },
    });
    // 事実なしでも手順の節と推奨は指示に入り、出どころの無い外れは確定関数で置き換わる。
    expect(seen).toContain('推奨');
    expect(seen).not.toContain('<operational_facts>');
    const r = settleDraftAgainstRecommendation({ block: b, selections: answer.selections });
    expect(r.selections.map((x) => x.selectedKey)).toEqual(['A']);
    expect(r.replacements.map((x) => x.cause)).toEqual(['source_missing']);
    expect(facts.status === 'unavailable' && facts.reason).toContain('失敗');
  });
});

describe('the instruction given to the model', () => {
  const md = [
    '# 質問',
    '```json:options',
    JSON.stringify({ questions: [q('Q1', 'A')] }),
    '```',
  ].join('\n');
  const lessonsReader = async () => ({ status: 'ok' as const, text: '教訓', headings: [] });

  async function systemPromptOf(guard?: { facts: string | null }): Promise<string> {
    let seen = '';
    await answerQuestionWithEvidence({
      questionMarkdown: md,
      useKnowledge: false,
      lessonsReader,
      shadowGuard: guard,
      chooser: async ({ systemPrompt }) => {
        seen = systemPrompt;
        return JSON.stringify({
          selections: [{ questionId: 'Q1', selectedKey: 'A', reason: 'r' }],
        });
      },
    });
    return seen;
  }

  test('チューザーに渡る指示に事実の本文が含まれる', async () => {
    const prompt = await systemPromptOf({
      facts: 'themeId が null のタスクは自動実行から見えない',
    });
    expect(prompt).toContain('themeId が null のタスクは自動実行から見えない');
    expect(prompt).toContain('出どころ');
    expect(prompt).toContain('推奨の理由');
  });

  test('shadowGuard 未指定では節が入らない', async () => {
    const block0 = block(q('Q1', 'A'));
    const prompt = await systemPromptOf(undefined);
    expect(prompt).toBe(buildSystemPrompt(block0));
    expect(prompt).not.toContain('出どころ');
    expect(prompt).not.toContain('operational_facts');
  });

  test('出力の source を読み、ない選択には付けない', () => {
    const b = block(q('Q1', 'A'), q('Q2', 'A'));
    const raw = JSON.stringify({
      selections: [
        { questionId: 'Q1', selectedKey: 'B', reason: 'r', source: { kind: 'task', quote: 'x' } },
        { questionId: 'Q2', selectedKey: 'A', reason: 'r' },
      ],
    });
    const parsed = parseChoices(raw, b);
    if (!('selections' in parsed)) throw new Error('unreadable');
    expect(parsed.selections[0].source).toEqual({ kind: 'task', quote: 'x' });
    expect('source' in parsed.selections[1]).toBe(false);
  });
});
