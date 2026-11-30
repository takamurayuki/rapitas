/**
 * recall-eval-scoring テスト
 *
 * hit@5 と MRR の手計算、正解の抽出（## 使用知識 と「使用知識 K-…」の行）、問い合わせから K- の番号を消すこと、
 * 正解0件の質問を母数から外して件数を出すこと、偏りの注記を必ず出すことを確かめる。
 */
import { describe, expect, mock, test } from 'bun:test';

mock.module('../../../config/database', () => ({ prisma: {} }));
const noop = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../../config/logger', () => ({ createLogger: () => noop, logger: noop }));

const {
  EVAL_BIAS_NOTE,
  aggregateEval,
  collectEvalQuestions,
  extractGoldIds,
  formatEvalJson,
  formatEvalReport,
  hitAtK,
  reciprocalRank,
  sampleCorpusIds,
  stripKnowledgeRefs,
} = await import('./recall-eval-scoring');

describe('hitAtK / reciprocalRank', () => {
  test('手計算と一致する', () => {
    expect(hitAtK([9, 8, 7, 6, 5, 1], [1])).toBe(0);
    expect(hitAtK([9, 8, 1], [1])).toBe(1);
    expect(reciprocalRank([9, 8, 1], [1, 8])).toBe(0.5);
    expect(reciprocalRank([9], [1])).toBe(0);
  });
});

describe('aggregateEval', () => {
  test('平均を取り、正解0件の質問は母数から外して数える', () => {
    const s = aggregateEval([
      { gold: [1], ranked: [1, 2] }, // hit, rr 1
      { gold: [3], ranked: [2, 4, 3] }, // hit, rr 1/3
      { gold: [5], ranked: [1, 2, 3, 4, 6, 5] }, // miss@5, rr 1/6
      { gold: [], ranked: [1] },
    ]);
    expect(s.cases).toBe(3);
    expect(s.skippedNoGold).toBe(1);
    expect(s.hitAt5).toBeCloseTo(2 / 3, 10);
    expect(s.mrr).toBeCloseTo((1 + 1 / 3 + 1 / 6) / 3, 10);
  });

  test('0件なら0', () => {
    expect(aggregateEval([])).toEqual({ cases: 0, skippedNoGold: 0, hitAt5: 0, mrr: 0 });
  });
});

describe('extractGoldIds / stripKnowledgeRefs', () => {
  const md = [
    '# 質問',
    'K-77 の手順と食い違う。どうするか。',
    '使用知識 K-16124, K-16627',
    '',
    '## 使用知識',
    '',
    '- K-12',
    '- K-13: 誤り — 古い',
    '',
    '## 回答',
    'A',
  ].join('\n');

  test('## 使用知識 の節と「使用知識 K-」の行から正解を作り、誤りの印は外す', () => {
    expect(extractGoldIds(md)).toEqual([12, 16124, 16627]);
  });

  test('インラインの誤り申告は以前の使用申告より優先する', () => {
    expect(extractGoldIds(`${md}\n使用知識 K-12: 誤り — 仕様変更済み`)).toEqual([16124, 16627]);
  });

  test('問い合わせから使用知識の節・行と K- の番号を消す', () => {
    const q = stripKnowledgeRefs(md);
    expect(q).not.toMatch(/K-\d/);
    expect(q).not.toContain('使用知識');
    expect(q).toContain('の手順と食い違う');
    expect(q).not.toContain('## 回答');
  });
});

describe('sampleCorpusIds / formatEvalReport', () => {
  test('正解と決定的に選んだ別の行を返す', () => {
    const all = Array.from({ length: 100 }, (_, i) => i + 1);
    const a = sampleCorpusIds(all, [50, 999], 10);
    expect(a).toContain(50);
    expect(a).not.toContain(999);
    expect(a).toHaveLength(11);
    expect(sampleCorpusIds(all, [50, 999], 10)).toEqual(a);
  });

  test('表と偏りの注記を必ず出す', () => {
    const r = formatEvalReport([
      { model: 'm', method: 'hybrid', cases: 2, skippedNoGold: 1, hitAt5: 0.5, mrr: 0.25 },
    ]);
    expect(r).toContain('| m | hybrid | 2 | 1 | 0.500 | 0.250 |');
    expect(r).toContain(EVAL_BIAS_NOTE);
    expect(formatEvalReport([])).toContain(EVAL_BIAS_NOTE);
  });
});

describe('collectEvalQuestions / formatEvalJson（評価CLIの出力の契約）', () => {
  test('回答本文を検索文に含めず、回答の後の使用申告は正解に使う', () => {
    const result = collectEvalQuestions(
      [
        {
          taskId: 1606,
          content: '# 質問\nどの方式を選ぶか\n\n## 回答\nLEAK_ANSWER_BODY\n\n## 使用知識\n- K-12',
        },
      ],
      () => null,
      10,
    );
    expect(result.questions[0].query).toBe('# 質問\nどの方式を選ぶか');
    expect(result.questions[0].gold).toEqual([12]);
  });

  const withGold = (n: number) => `# 質問${n}
使用知識 K-${n}
`;
  const options = [
    '```json:options',
    '{"kind":"execution_continuation","questions":[{"id":"Q1","summary":"s","options":[{"key":"A","label":"a"}],"recommended":"A","recommendedReason":"r"}]}',
    '```',
  ].join('\n');

  test('正解のない質問は落とさず数え、同じ質問は1回だけ数える', () => {
    const r = collectEvalQuestions(
      [
        { taskId: 1, content: withGold(10) },
        { taskId: 2, content: '# 正解なし' },
        { taskId: 2, content: '# 正解なし' },
        { taskId: 3, content: `${withGold(11)}${options}` },
      ],
      (id) => (id === 3 ? 7 : null),
      10,
    );
    expect(r.questions.map((q) => q.gold)).toEqual([[10], [11]]);
    expect(r.noGold).toBe(1);
    expect(r.questions[1]).toMatchObject({ themeId: 7, questionKind: 'execution_continuation' });
    expect(r.questions[0].query).not.toMatch(/K-\d/);
  });

  test('上限に達したら残りは読まない', () => {
    const r = collectEvalQuestions(
      [
        { taskId: 1, content: withGold(1) },
        { taskId: 2, content: withGold(2) },
      ],
      () => null,
      1,
    );
    expect(r.questions).toHaveLength(1);
  });

  test('JSON にも偏りの注記と正解なしの件数を必ず入れる', () => {
    const json = JSON.parse(formatEvalJson({ questions: 2, noGold: 1, corpus: 5 }, []));
    expect(json.note).toBe(EVAL_BIAS_NOTE);
    expect(json.noGold).toBe(1);
    expect(json.results).toEqual([]);
  });
});

describe('decideModelSwitch（task 1606 E3/E4）', () => {
  const row = (model: string, hitAt5: number, mrr: number, cases = 30) => ({
    model,
    method: 'hybrid',
    cases,
    skippedNoGold: 0,
    hitAt5,
    mrr,
  });
  const BASE = 'Xenova/all-MiniLM-L6-v2';

  test('30問以上・hit@5 が5ポイント以上改善・MRR が悪化しないときだけ切り替える', async () => {
    const { decideModelSwitch } = await import('./recall-eval-scoring');
    const d = decideModelSwitch([row(BASE, 0.5, 0.4), row('e5', 0.55, 0.4)], {
      baseline: BASE,
      complete: true,
    });
    expect(d).toMatchObject({ switchTo: 'e5', reason: 'improved' });
  });

  test('境界: 29問・4.9ポイント・MRR の悪化は切り替えない', async () => {
    const { decideModelSwitch } = await import('./recall-eval-scoring');
    const opts = { baseline: BASE, complete: true };
    expect(decideModelSwitch([row(BASE, 0.5, 0.4, 29), row('e5', 0.6, 0.5, 29)], opts).reason).toBe(
      'insufficient_questions',
    );
    expect(
      decideModelSwitch([row(BASE, 0.5, 0.4), row('e5', 0.549, 0.5)], opts).switchTo,
    ).toBeNull();
    expect(
      decideModelSwitch([row(BASE, 0.5, 0.4), row('e5', 0.6, 0.39)], opts).switchTo,
    ).toBeNull();
  });

  test('一部のモデルが失敗した・現行の結果がないときは比較未完了で切り替えない', async () => {
    const { decideModelSwitch } = await import('./recall-eval-scoring');
    expect(
      decideModelSwitch([row(BASE, 0.5, 0.4), row('e5', 0.9, 0.9)], {
        baseline: BASE,
        complete: false,
      }),
    ).toMatchObject({ switchTo: null, reason: 'incomplete' });
    expect(
      decideModelSwitch([row('e5', 0.9, 0.9)], { baseline: BASE, complete: true }).reason,
    ).toBe('incomplete');
  });
});
