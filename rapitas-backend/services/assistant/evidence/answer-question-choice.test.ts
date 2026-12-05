/**
 * answer-question の指示と読み取りのテスト（task 1793）
 *
 * 実際の questionId と key がモデルへの指示に入ること、前後に文がある JSON を読めること、
 * 選択肢にない key と一部だけの回答は引き続き弾くこと、読めなかった理由の分類を確かめる。
 * NOTE: choice-format は直接 import しない。修正前のコミットでも読み込めて失敗するように。
 */
import { describe, expect, mock, test } from 'bun:test';

const noop = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../../config/logger', () => ({ createLogger: () => noop, logger: noop }));
mock.module('./gather-decision-evidence', () => ({
  gatherDecisionEvidence: async () => {
    throw new Error('useKnowledge: false のテストでは呼ばれない');
  },
  KNOWLEDGE_RECALL_LIMIT: 15,
  EVIDENCE_MAX_CHARS: { question: 6000, task_draft: 2000, status: 6000, coordination: 6000 },
}));

const { answerQuestionWithEvidence } = await import('./answer-question');

const IDS = ['criteria', 'design:d1', 'design:d2'] as const;
const KEYS: Record<(typeof IDS)[number], string[]> = {
  criteria: ['adopt', 'keep'],
  'design:d1': ['A', 'B', 'C'],
  'design:d2': ['A', 'B', 'C'],
};

const QUESTION = [
  '# 仕様確認',
  '完了条件と設計の確認です。',
  '```json:options',
  JSON.stringify({
    kind: 'execution_continuation',
    questions: IDS.map((id) => ({
      id,
      summary: `${id} をどうするか`,
      options: KEYS[id].map((key) => ({ key, label: `案${key}` })),
      recommended: KEYS[id][0],
      recommendedReason: 'r',
    })),
  }),
  '```',
].join('\n');

const PICKS = [
  { questionId: 'criteria', selectedKey: 'adopt', reason: 'r1' },
  { questionId: 'design:d1', selectedKey: 'B', reason: 'r2' },
  { questionId: 'design:d2', selectedKey: 'C', reason: 'r3' },
];
const json = (selections: unknown) => JSON.stringify({ selections });
const GOOD = json(PICKS);
const TRAILER = '\n補足: 形式は {key} です。';
const UNKNOWN_KEY = json([{ ...PICKS[0], selectedKey: 'Z' }, PICKS[1], PICKS[2]]);
const PARTIAL = json([PICKS[0]]);

async function ask(raw: string) {
  const systemPrompts: string[] = [];
  const result = await answerQuestionWithEvidence({
    questionMarkdown: QUESTION,
    useKnowledge: false,
    lessonsReader: async () => ({ status: 'ok' as const, text: '教訓', headings: [] }),
    chooser: async ({ systemPrompt }) => {
      systemPrompts.push(systemPrompt);
      return raw;
    },
    now: new Date('2026-12-05T00:00:00Z'),
  });
  return { result, systemPrompt: systemPrompts[0] };
}

const selected = (r: { selections: { questionId: string; selectedKey: string }[] }) =>
  r.selections.map((s) => `${s.questionId}=${s.selectedKey}`);
const EXPECTED = ['criteria=adopt', 'design:d1=B', 'design:d2=C'];

describe('受入条件2: 指示と読み取り', () => {
  test('(a) 指示に実際の questionId と key が引用符付きで入る', async () => {
    const { systemPrompt } = await ask(GOOD);
    for (const id of IDS) {
      const keys = KEYS[id].map((k) => `"${k}"`).join(' | ');
      expect(systemPrompt).toContain(`questionId "${id}": selectedKey は ${keys}`);
    }
  });

  test('(b) JSON の後に波括弧を含む説明が続く出力を、選択肢どおりに読む', async () => {
    const { result } = await ask(`${GOOD}${TRAILER}`);
    expect(result.outcome).toBe('answered');
    expect(selected(result)).toEqual(EXPECTED);
    expect(result.invalidChoice).toBeUndefined();
  });

  test.each([
    ['選択肢にない key', UNKNOWN_KEY],
    ['選択肢にない key と後ろの説明', `${UNKNOWN_KEY}${TRAILER}`],
    ['一部の質問だけ', PARTIAL],
    ['一部の質問だけと後ろの説明', `${PARTIAL}${TRAILER}`],
  ])('(c) %s は invalid_choice のまま', async (_n, raw) => {
    const { result } = await ask(raw);
    expect(result).toMatchObject({
      outcome: 'escalate',
      reason: 'invalid_choice',
      selections: [],
    });
  });
});

describe('読めなかった理由の種類', () => {
  const other = json([{ ...PICKS[0], selectedKey: 'keep' }, PICKS[1], PICKS[2]]);
  test.each([
    ['空の出力', '', 'no_json'],
    ['地の文だけ', '判断できません', 'no_json'],
    ['引用符が壊れた JSON', '{"selections":[{"reason":"a"b"}]}', 'json_parse_error'],
    ['途中で切れた出力', GOOD.slice(0, -5), 'json_parse_error'],
    ['selections が配列でない', '{"selections":{"criteria":"adopt"}}', 'selections_not_array'],
    ['selections がない', '{"criteria":"adopt"}', 'selections_not_array'],
    ['入れ子の selections', `{"answer":${GOOD}}`, 'selections_not_array'],
    [
      'questionId の不一致',
      json([PICKS[0], { ...PICKS[1], questionId: 'd1' }, PICKS[2]]),
      'question_id_mismatch',
    ],
    ['一部の質問だけ', PARTIAL, 'partial_answer'],
    ['空の selections', json([]), 'partial_answer'],
    ['null の要素だけ', json([null]), 'partial_answer'],
    [
      'selectedKey がない',
      json([{ questionId: 'criteria', key: 'adopt' }, PICKS[1], PICKS[2]]),
      'missing_key',
    ],
    ['選択肢にない key', UNKNOWN_KEY, 'unknown_key'],
    ['食い違う JSON が2つ', `${GOOD}\nやはり ${other}`, 'conflicting_json'],
    ['有効な JSON の後に無効な JSON', `${GOOD}\n${UNKNOWN_KEY}`, 'unknown_key'],
  ])('%s → %s', async (_n, raw, kind) => {
    const { result } = await ask(raw);
    expect(result.reason).toBe('invalid_choice');
    expect(result.invalidChoice).toEqual({ kind: kind as never, rawHead: raw });
  });

  test('生の出力は先頭 2,000 文字まで', async () => {
    for (const length of [2000, 2001]) {
      const raw = 'あ'.repeat(length);
      const { result } = await ask(raw);
      expect(result.invalidChoice?.rawHead).toBe(raw.slice(0, 2000));
    }
  });
});

describe('採用する出力', () => {
  const template = json([{ questionId: '<questionId>', selectedKey: '<key>' }]);
  test.each([
    ['前置きとコードブロック', `回答です。\n\`\`\`json\n${GOOD}\n\`\`\`\n以上です。`],
    ['形式例を写した後の本回答', `形式: ${template}\n回答: ${GOOD}`],
    ['閉じない波括弧の後の JSON', `記号 { について。\n${GOOD}`],
    ['同じ選択の JSON が2つ', `${GOOD}\n${GOOD}`],
    [
      '文字列に波括弧と引用符',
      json([{ ...PICKS[0], reason: '} と { と \\" です' }, PICKS[1], PICKS[2]]),
    ],
    ['余分な questionId', json([...PICKS, { questionId: 'extra', selectedKey: 'A' }])],
    [
      '重複する questionId は最初のもの',
      json([...PICKS, { questionId: 'criteria', selectedKey: 'keep' }]),
    ],
  ])('%s', async (_n, raw) => {
    const { result } = await ask(raw);
    expect(result.outcome).toBe('answered');
    expect(selected(result)).toEqual(EXPECTED);
  });
});
