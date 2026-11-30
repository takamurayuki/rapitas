/**
 * evidence-conflicts.edge-cases テスト
 *
 * 状態が不明な食い違い（needsReview と解決値の併存、解決日時なし、未知の解決値）は未解決として扱う（CX6）。
 * 最新側が関連度の下限未満なら自動採用しない（CX5）。棄却した側に未解決の組が残れば人に回す（CX7）。
 * 読み切れなかった食い違いは保留にする（CX2）。循環・重複辺でもまとまりを分割しない（CX1）。
 */
import { describe, expect, test } from 'bun:test';
import {
  buildKnowledgeUnits,
  discardedIds,
  isUnresolvedAt,
  type ContradictionRow,
} from './evidence-conflicts';
import type { EvidenceItem, EvidenceUnit } from './evidence-types';

function k(id: number, at: string, over: Partial<EvidenceItem> = {}): EvidenceItem {
  return {
    ref: `K-${id}`,
    source: 'knowledge',
    id,
    title: `t${id}`,
    body: 'b',
    at: new Date(at),
    channel: 'vector',
    relevance: 0.5,
    vecRel: 0.5,
    lexRel: 0,
    facetRel: 0,
    validationStatus: 'pending',
    ...over,
  };
}
function c(
  id: number,
  a: number,
  b: number,
  over: Partial<ContradictionRow> = {},
): ContradictionRow {
  return {
    id,
    entryAId: a,
    entryBId: b,
    resolution: null,
    resolvedAt: null,
    needsReview: false,
    createdAt: new Date('2026-11-01T00:00:00Z'),
    ...over,
  };
}
const refsOf = (units: EvidenceUnit[]) =>
  units.map((u) =>
    u.kind === 'single' ? u.item.ref : u.group.members.map((m) => m.ref).join('+'),
  );

describe('buildKnowledgeUnits — 不明な状態と追加の反例（CX2/CX5/CX6/CX7）', () => {
  const R = new Date('2026-11-02T00:00:00Z');

  test('CX6: needsReview と解決値の併存・解決日時なし・未知の解決値は未解決として扱う', () => {
    expect(
      isUnresolvedAt(c(1, 1, 2, { resolution: 'keep_a', resolvedAt: R, needsReview: true })),
    ).toBe(true);
    expect(isUnresolvedAt(c(2, 1, 2, { resolution: 'keep_a', resolvedAt: null }))).toBe(true);
    expect(isUnresolvedAt(c(3, 1, 2, { resolution: 'archived', resolvedAt: R }))).toBe(true);
    expect(isUnresolvedAt(c(4, 1, 2, { resolution: 'keep_a', resolvedAt: R }))).toBe(false);
    // keep_a without a date does not discard anything
    expect(discardedIds([c(5, 1, 2, { resolution: 'keep_a', resolvedAt: null })]).size).toBe(0);
  });

  test('CX5: 最も新しい側が関連度の下限未満なら、新しい側も古い側も自動採用しない', () => {
    const r = buildKnowledgeUnits(
      [k(1, '2026-10-01T00:00:00Z', { relevance: 0.8 })],
      [c(10, 1, 2)],
      new Map([[2, k(2, '2026-11-01T00:00:00Z', { relevance: 0.1 })]]),
    );
    if (r.units[0].kind !== 'group') throw new Error('expected a group');
    expect(r.units[0].group.needsHuman).toBe(true);
    expect(r.units[0].group.reason).toBe('adopted_below_floor');
    expect(r.units[0].group.adoptedRef).toBeNull();
  });

  test('CX7: keep_a で捨てた側に未解決の別の組が残るなら、その組は人に回す', () => {
    const r = buildKnowledgeUnits(
      [k(1, '2026-10-01T00:00:00Z'), k(3, '2026-11-01T00:00:00Z')],
      [c(10, 1, 2, { resolution: 'keep_a', resolvedAt: R }), c(11, 2, 3)],
      new Map([[2, k(2, '2026-10-15T00:00:00Z')]]),
    );
    expect(refsOf(r.units)).toEqual(['K-1', 'K-3+K-2']);
    const g = r.units[1];
    if (g.kind !== 'group') throw new Error('expected a group');
    expect(g.group.needsHuman).toBe(true);
    expect(g.group.reason).toBe('discarded_link');
  });

  test('CX2: 食い違いを読み切れなかった知識を含むまとまりは保留にし、読めない番号を返す', () => {
    const r = buildKnowledgeUnits(
      [k(1, '2026-10-01T00:00:00Z'), k(4, '2026-10-01T00:00:00Z')],
      [c(10, 1, 2)],
      new Map([[2, k(2, '2026-11-01T00:00:00Z')]]),
      undefined,
      { incompleteIds: new Set([2, 4]) },
    );
    expect(r.units).toEqual([]);
    expect(r.withheld.sort()).toEqual(['K-1', 'K-2', 'K-4']);
    expect(r.missing.sort()).toEqual(['K-2', 'K-4']);
  });

  test('CX1: 循環・重複辺でも同じ知識を二重に数えず、まとまりを分割しない', () => {
    const r = buildKnowledgeUnits(
      [k(1, '2026-10-01T00:00:00Z'), k(2, '2026-10-02T00:00:00Z'), k(3, '2026-10-03T00:00:00Z')],
      [c(10, 1, 2), c(11, 2, 3), c(12, 3, 1), c(13, 2, 1)],
      new Map(),
    );
    expect(r.units).toHaveLength(1);
    if (r.units[0].kind !== 'group') throw new Error('expected a group');
    expect(r.units[0].group.members.map((m) => m.ref)).toEqual(['K-1', 'K-2', 'K-3']);
    expect(r.units[0].group.contradictionIds).toEqual([10, 11, 12, 13]);
  });

  test('相手が欠けたときは読めない番号を返す（F1）', () => {
    const r = buildKnowledgeUnits([k(1, '2026-10-01T00:00:00Z')], [c(10, 1, 7)], new Map());
    expect(r.missing).toEqual(['K-7']);
  });
});
