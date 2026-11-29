/**
 * evidence-conflicts テスト
 *
 * KnowledgeContradiction の組（A/B 両方向・needsReview を含む）を両方示し、updatedAt の新しいほうを採る。
 * 両方 validated・同じ時刻なら人に回す。keep_a/keep_b は残した側だけ。asOf 以後の解決は未解決扱い（受入条件3）。
 */
import { describe, expect, test } from 'bun:test';
import {
  buildKnowledgeUnits,
  decidePair,
  discardedIds,
  isUnresolvedAt,
  knowledgeDate,
  type ContradictionRow,
} from './evidence-conflicts';
import { selectUnits } from './evidence-relevance';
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
  units.map((u) => (u.kind === 'single' ? u.item.ref : `${u.pair.first.ref}+${u.pair.second.ref}`));

describe('decidePair', () => {
  test('updatedAt が新しいほうを採る（どちらの向きでも）', () => {
    const older = k(1, '2026-10-01T00:00:00Z');
    const newer = k(2, '2026-11-01T00:00:00Z');
    expect(decidePair(older, newer)).toEqual({
      adoptedRef: 'K-2',
      needsHuman: false,
      reason: 'newer',
    });
    expect(decidePair(newer, older).adoptedRef).toBe('K-2');
  });

  test('両方 validated なら日付で決めず人に回す', () => {
    const a = k(1, '2026-10-01T00:00:00Z', { validationStatus: 'validated' });
    const b = k(2, '2026-11-01T00:00:00Z', { validationStatus: 'validated' });
    expect(decidePair(a, b)).toEqual({
      adoptedRef: null,
      needsHuman: true,
      reason: 'both_validated',
    });
  });

  test('updatedAt がミリ秒まで同じなら人に回す', () => {
    const a = k(1, '2026-10-01T00:00:00.123Z');
    const b = k(2, '2026-10-01T00:00:00.123Z');
    expect(decidePair(a, b)).toMatchObject({
      adoptedRef: null,
      needsHuman: true,
      reason: 'same_time',
    });
  });
});

describe('buildKnowledgeUnits', () => {
  test('A 側・B 側どちらで引いても相手を読み、組として両方示す', () => {
    const cand = [k(1, '2026-10-01T00:00:00Z')];
    const partner = k(2, '2026-11-01T00:00:00Z', { relevance: 0, channel: 'none' });
    for (const row of [c(10, 1, 2), c(11, 2, 1)]) {
      const units = buildKnowledgeUnits(cand, [row], new Map([[2, partner]]));
      expect(units).toHaveLength(1);
      expect(units[0].kind).toBe('pair');
      if (units[0].kind === 'pair') expect(units[0].pair.adoptedRef).toBe('K-2');
    }
  });

  test('needsReview の組も未解決として扱う', () => {
    const units = buildKnowledgeUnits(
      [k(1, '2026-10-01T00:00:00Z')],
      [c(10, 1, 2, { needsReview: true })],
      new Map([[2, k(2, '2026-11-01T00:00:00Z')]]),
    );
    expect(units[0].kind).toBe('pair');
  });

  test('keep_a なら残した側だけを使い、捨てた側は候補から外す', () => {
    const resolved = c(10, 1, 2, {
      resolution: 'keep_a',
      resolvedAt: new Date('2026-11-02T00:00:00Z'),
    });
    const units = buildKnowledgeUnits(
      [k(1, '2026-10-01T00:00:00Z'), k(2, '2026-11-01T00:00:00Z')],
      [resolved],
      new Map(),
    );
    expect(refsOf(units)).toEqual(['K-1']);
    expect(discardedIds([c(1, 5, 6, { resolution: 'keep_b' })])).toEqual(new Set([5]));
  });

  test('merge / dismiss は食い違いなし', () => {
    const units = buildKnowledgeUnits(
      [k(1, '2026-10-01T00:00:00Z'), k(2, '2026-11-01T00:00:00Z')],
      [c(10, 1, 2, { resolution: 'dismiss' }), c(11, 1, 2, { resolution: 'merge' })],
      new Map(),
    );
    expect(refsOf(units)).toEqual(['K-1', 'K-2']);
  });

  test('resolvedAt ≥ asOf の組は未解決として扱う。createdAt ≥ asOf の組は見ない', () => {
    const asOf = new Date('2026-11-10T00:00:00Z');
    const lateResolve = c(10, 1, 2, { resolution: 'keep_a', resolvedAt: asOf });
    expect(isUnresolvedAt(lateResolve, asOf)).toBe(true);
    const units = buildKnowledgeUnits(
      [k(1, '2026-10-01T00:00:00Z'), k(2, '2026-11-01T00:00:00Z')],
      [lateResolve],
      new Map(),
      asOf,
    );
    expect(refsOf(units)).toEqual(['K-1+K-2']);
    const lateDetect = c(11, 1, 2, { createdAt: asOf });
    expect(
      refsOf(buildKnowledgeUnits([k(1, '2026-10-01T00:00:00Z')], [lateDetect], new Map(), asOf)),
    ).toEqual(['K-1']);
  });

  test('相手の行は上限に数えない（組は1枠）', () => {
    const cands = [1, 3, 4, 5, 6].map((id) =>
      k(id, '2026-10-01T00:00:00Z', { relevance: 0.9 - id / 100 }),
    );
    const units = buildKnowledgeUnits(
      cands,
      [c(10, 1, 2)],
      new Map([[2, k(2, '2026-11-01T00:00:00Z', { relevance: 0 })]]),
    );
    const r = selectUnits(units, 5);
    expect(r.kept).toHaveLength(5);
    expect(r.droppedByLimit).toBe(0);
    expect(refsOf(r.kept)).toContain('K-1+K-2');
  });
});

describe('knowledgeDate', () => {
  test('asOf なしは updatedAt、asOf ありで updatedAt ≥ asOf なら createdAt', () => {
    const created = new Date('2026-10-01T00:00:00Z');
    const updated = new Date('2026-11-20T00:00:00Z');
    expect(knowledgeDate(created, updated)).toBe(updated);
    expect(knowledgeDate(created, updated, new Date('2026-11-21T00:00:00Z'))).toBe(updated);
    expect(knowledgeDate(created, updated, new Date('2026-11-10T00:00:00Z'))).toBe(created);
  });
});
