/**
 * evidence-relevance テスト
 *
 * 重み付き和（0.6/0.3/0.1）、知識以外の正規化、下限 0.2 の境界、出どころごとの上限、
 * 関連度→日付→ID の並び順、語だけの一致にも関連度が付くことを確かめる（受入条件5）。
 */
import { describe, expect, test } from 'bun:test';
import {
  EVIDENCE_LIMITS,
  RELEVANCE_FLOOR,
  RELEVANCE_WEIGHTS,
  knowledgeRelevance,
  nonVectorRelevance,
  selectUnits,
  unitRelevance,
} from './evidence-relevance';
import type { EvidenceItem, EvidenceUnit } from './evidence-types';

function item(id: number, relevance: number, at = '2026-11-01'): EvidenceItem {
  return {
    ref: `K-${id}`,
    source: 'knowledge',
    id,
    title: `t${id}`,
    body: 'b',
    at: new Date(`${at}T00:00:00Z`),
    channel: 'vector',
    relevance,
    vecRel: relevance,
    lexRel: 0,
    facetRel: 0,
  };
}
const single = (i: EvidenceItem): EvidenceUnit => ({ kind: 'single', item: i });

describe('knowledgeRelevance', () => {
  test('重み付き和: vecRel 0.5・lexRel 0.2・facetRel 1/3 → 0.3933…', () => {
    expect(RELEVANCE_WEIGHTS).toEqual({ vector: 0.6, lexical: 0.3, facet: 0.1 });
    // similarity 0.55 + 0.5*0.45 = 0.775 → vecRel 0.5 ; lexical 0.15 + 0.2*0.85 = 0.32 → lexRel 0.2
    const r = knowledgeRelevance({ similarity: 0.775, lexicalScore: 0.32, matchedFacetTypes: 1 });
    expect(r.vecRel).toBeCloseTo(0.5, 10);
    expect(r.lexRel).toBeCloseTo(0.2, 10);
    expect(r.facetRel).toBeCloseTo(1 / 3, 10);
    expect(r.relevance).toBeCloseTo(0.6 * 0.5 + 0.3 * 0.2 + 0.1 / 3, 10);
  });

  test('語だけの一致（similarity 0）でも関連度が付く', () => {
    const r = knowledgeRelevance({ similarity: 0, lexicalScore: 1, matchedFacetTypes: 0 });
    expect(r.vecRel).toBe(0);
    expect(r.relevance).toBeCloseTo(0.3, 10);
  });

  test('下限以下は0、上は1に丸める', () => {
    const r = knowledgeRelevance({ similarity: 0.4, lexicalScore: null, matchedFacetTypes: 9 });
    expect(r.vecRel).toBe(0);
    expect(r.lexRel).toBe(0);
    expect(r.facetRel).toBe(1);
  });
});

describe('nonVectorRelevance', () => {
  test('ベクトルのない出どころは 0.75·lexRel + 0.25·facetRel に正規化する', () => {
    const r = nonVectorRelevance({ lexicalScore: 1, matchedFacetTypes: 3 });
    expect(r.relevance).toBeCloseTo(1, 10);
    const h = nonVectorRelevance({ lexicalScore: 0.575, matchedFacetTypes: 0 });
    expect(h.relevance).toBeCloseTo(0.75 * 0.5, 10);
    expect(h.vecRel).toBe(0);
  });
});

describe('selectUnits', () => {
  test('下限 0.2 ちょうどは採り、0.1999 は採らない', () => {
    expect(RELEVANCE_FLOOR).toBe(0.2);
    const r = selectUnits([single(item(1, 0.2)), single(item(2, 0.1999))], 5);
    expect(r.kept.map((u) => (u.kind === 'single' ? u.item.ref : ''))).toEqual(['K-1']);
    expect(r.belowFloor).toBe(1);
  });

  test('上限を超えた分は切られ、件数が返る', () => {
    const units = Array.from({ length: 20 }, (_, i) => single(item(i + 1, 0.9 - i * 0.01)));
    const r = selectUnits(units, EVIDENCE_LIMITS.knowledge);
    expect(EVIDENCE_LIMITS).toEqual({ knowledge: 5, decision: 5, task: 3, episode: 2 });
    expect(r.kept).toHaveLength(5);
    expect(r.droppedByLimit).toBe(15);
  });

  test('並び順は関連度の降順、同点は日付の新しい順、その次は ID', () => {
    const r = selectUnits(
      [
        single(item(3, 0.5, '2026-10-01')),
        single(item(2, 0.5, '2026-11-01')),
        single(item(1, 0.5, '2026-11-01')),
        single(item(9, 0.8, '2025-01-01')),
      ],
      5,
    );
    expect(r.kept.map((u) => (u.kind === 'single' ? u.item.id : 0))).toEqual([9, 1, 2, 3]);
  });

  test('組の関連度は2つのうち高いほう', () => {
    const pair: EvidenceUnit = {
      kind: 'pair',
      pair: {
        contradictionId: 1,
        first: item(1, 0.1),
        second: item(2, 0.6),
        adoptedRef: 'K-2',
        needsHuman: false,
        reason: 'newer',
      },
    };
    expect(unitRelevance(pair)).toBe(0.6);
    expect(selectUnits([pair], 5).kept).toHaveLength(1);
  });

  test('空の入力は空', () => {
    expect(selectUnits([], 5)).toEqual({ kept: [], belowFloor: 0, droppedByLimit: 0 });
  });
});
