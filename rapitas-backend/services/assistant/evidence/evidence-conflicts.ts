/**
 * evidence-conflicts
 *
 * Turns KnowledgeContradiction rows into evidence units (operator decision
 * D1-5): entries linked by unresolved contradictions form ONE group shown with
 * every member as one slot. The newest `updatedAt` wins unless any linked pair
 * is both validated or the newest time is shared, in which case a human
 * decides. A group with a partner that cannot be read is withheld, never used
 * alone. Resolved keep_a / keep_b drop the discarded side.
 * Pure functions only. NOT responsible for loading the rows.
 */
import type { EvidenceItem, EvidenceUnit, ConflictGroup } from './evidence-types';

/** The KnowledgeContradiction columns used here. */
export interface ContradictionRow {
  id: number;
  entryAId: number;
  entryBId: number;
  resolution: string | null;
  resolvedAt: Date | null;
  needsReview: boolean;
  createdAt: Date;
}

/**
 * Date a knowledge row is shown and compared with: updatedAt, except that with
 * `asOf` an updatedAt at/after it did not exist yet, so createdAt is used.
 *
 * @param createdAt - Row creation. / 作成日時
 * @param updatedAt - Row update. / 更新日時
 * @param asOf - Optional cut-off. / 時点
 * @returns Effective date. / 採用する日時
 */
export function knowledgeDate(createdAt: Date, updatedAt: Date, asOf?: Date): Date {
  if (asOf && updatedAt.getTime() >= asOf.getTime()) return createdAt;
  return updatedAt;
}

/**
 * Whether a pair counts as unresolved at the cut-off. A resolution made at or
 * after `asOf` was not known yet.
 *
 * @param c - Contradiction. / 食い違い
 * @param asOf - Optional cut-off. / 時点
 * @returns True when unresolved. / 未解決か
 */
export function isUnresolvedAt(c: ContradictionRow, asOf?: Date): boolean {
  if (c.resolution == null) return true;
  if (!asOf) return false;
  return c.resolvedAt == null || c.resolvedAt.getTime() >= asOf.getTime();
}

/** Contradictions that existed at the cut-off. */
function visible(rows: ContradictionRow[], asOf?: Date): ContradictionRow[] {
  return asOf ? rows.filter((c) => c.createdAt.getTime() < asOf.getTime()) : rows;
}

/**
 * Ids discarded by a resolved keep_a / keep_b.
 *
 * @param rows - Contradictions. / 食い違い
 * @param asOf - Optional cut-off. / 時点
 * @returns Discarded entry ids. / 捨てられた側
 */
export function discardedIds(rows: ContradictionRow[], asOf?: Date): Set<number> {
  const out = new Set<number>();
  for (const c of visible(rows, asOf)) {
    if (isUnresolvedAt(c, asOf)) continue;
    if (c.resolution === 'keep_a') out.add(c.entryBId);
    else if (c.resolution === 'keep_b') out.add(c.entryAId);
  }
  return out;
}

type Decision = Pick<ConflictGroup, 'adoptedRef' | 'needsHuman' | 'reason'>;

const timeOf = (i: EvidenceItem) => (i.comparedAt ?? i.at).getTime();

/**
 * Decide a group. Validated-vs-validated edges are checked FIRST so two
 * verified entries are never settled by date; then the newest member wins
 * unless the newest time is shared.
 *
 * @param members - Group members. / まとまりの知識
 * @param edges - Contradicting member pairs. / 食い違う組
 * @returns Adopted ref (or null), whether a human must decide, and why. / 判定
 */
export function decideGroup(
  members: EvidenceItem[],
  edges: Array<[EvidenceItem, EvidenceItem]>,
): Decision {
  const validated = (i: EvidenceItem) => i.validationStatus === 'validated';
  if (edges.some(([a, b]) => validated(a) && validated(b))) {
    return { adoptedRef: null, needsHuman: true, reason: 'both_validated' };
  }
  const newest = Math.max(...members.map(timeOf));
  const top = members.filter((m) => timeOf(m) === newest);
  if (top.length !== 1) return { adoptedRef: null, needsHuman: true, reason: 'same_time' };
  return { adoptedRef: top[0].ref, needsHuman: false, reason: 'newer' };
}

/**
 * Decide one unresolved pair (a two-member group).
 *
 * @param a - One side. / 片方
 * @param b - Other side. / もう片方
 * @returns Adopted ref (or null), whether a human must decide, and why. / 判定
 */
export function decidePair(a: EvidenceItem, b: EvidenceItem): Decision {
  return decideGroup([a, b], [[a, b]]);
}

/**
 * Build selection units from knowledge candidates. Discarded sides are
 * removed; every candidate reachable through unresolved contradictions joins
 * one group (all its contradictions, not just the first). A group that touches
 * a partner which could not be read (missing, rejected, after asOf) is
 * withheld entirely, because showing only one side would adopt it unseen.
 *
 * @param candidates - Knowledge candidates in rank order. / 候補
 * @param rows - Contradictions touching them (either side). / 食い違い
 * @param partners - Loaded partner rows not among the candidates. / 相手の行
 * @param asOf - Optional cut-off. / 時点
 * @returns Units (singles and groups) and the refs withheld. / 単位と保留
 */
export function buildKnowledgeUnits(
  candidates: EvidenceItem[],
  rows: ContradictionRow[],
  partners: Map<number, EvidenceItem>,
  asOf?: Date,
): { units: EvidenceUnit[]; withheld: string[] } {
  const discarded = discardedIds(rows, asOf);
  const live = candidates.filter((c) => !discarded.has(c.id));
  const byId = new Map<number, EvidenceItem>(live.map((c) => [c.id, c]));
  const lookup = (id: number) => byId.get(id) ?? partners.get(id);
  const open = visible(rows, asOf)
    .filter((c) => isUnresolvedAt(c, asOf) && c.entryAId !== c.entryBId)
    .filter((c) => !discarded.has(c.entryAId) && !discarded.has(c.entryBId))
    .sort((x, y) => x.id - y.id);
  const adj = new Map<number, ContradictionRow[]>();
  for (const c of open) {
    adj.set(c.entryAId, [...(adj.get(c.entryAId) ?? []), c]);
    adj.set(c.entryBId, [...(adj.get(c.entryBId) ?? []), c]);
  }
  const done = new Set<number>();
  const units: EvidenceUnit[] = [];
  const withheld: string[] = [];
  for (const cand of live) {
    if (done.has(cand.id)) continue;
    if (!adj.has(cand.id)) {
      done.add(cand.id);
      units.push({ kind: 'single', item: cand });
      continue;
    }
    // Walk the whole connected component before deciding anything.
    const ids: number[] = [];
    const edges = new Map<number, ContradictionRow>();
    const stack = [cand.id];
    while (stack.length > 0) {
      const id = stack.pop()!;
      if (ids.includes(id)) continue;
      ids.push(id);
      for (const c of adj.get(id) ?? []) {
        edges.set(c.id, c);
        const other = c.entryAId === id ? c.entryBId : c.entryAId;
        if (!ids.includes(other)) stack.push(other);
      }
    }
    for (const id of ids) done.add(id);
    const found = ids.map((id) => lookup(id));
    if (found.some((m) => !m)) {
      for (const m of found) if (m) withheld.push(m.ref);
      continue;
    }
    const items = found as EvidenceItem[];
    const rank = (m: EvidenceItem) => {
      const r = live.findIndex((c) => c.id === m.id);
      return r < 0 ? live.length + m.id : r;
    };
    const members = [...items].sort((a, b) => rank(a) - rank(b));
    const sortedEdges = [...edges.values()].sort((x, y) => x.id - y.id);
    const pairs = sortedEdges.map(
      (c) => [lookup(c.entryAId)!, lookup(c.entryBId)!] as [EvidenceItem, EvidenceItem],
    );
    units.push({
      kind: 'group',
      group: {
        contradictionIds: sortedEdges.map((c) => c.id),
        members,
        ...decideGroup(members, pairs),
      },
    });
  }
  return { units, withheld };
}
