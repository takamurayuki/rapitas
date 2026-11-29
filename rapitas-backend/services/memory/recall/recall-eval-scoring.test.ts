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
  extractGoldIds,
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

  test('問い合わせから使用知識の節・行と K- の番号を消す', () => {
    const q = stripKnowledgeRefs(md);
    expect(q).not.toMatch(/K-\d/);
    expect(q).not.toContain('使用知識');
    expect(q).toContain('の手順と食い違う');
    expect(q).toContain('## 回答');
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
