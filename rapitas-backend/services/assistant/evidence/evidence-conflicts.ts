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
import { RELEVANCE_FLOOR } from './evidence-relevance';
import type { EvidenceItem, EvidenceUnit, ConflictGroup } from './evidence-types';

/** Resolution values with a known meaning; anything else stays unresolved. */
const KNOWN_RESOLUTIONS = new Set(['keep_a', 'keep_b', 'merge', 'dismiss']);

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
 * Whether a pair counts as unresolved at the cut-off. Unknown states are never
 * read as resolved: a missing or unknown resolution, a resolution without a
 * date, a pair still flagged `needsReview`, or one resolved at/after `asOf`.
 *
 * @param c - Contradiction. / 食い違い
 * @param asOf - Optional cut-off. / 時点
 * @returns True when unresolved. / 未解決か
 */
export function isUnresolvedAt(c: ContradictionRow, asOf?: Date): boolean {
  if (c.resolution == null || !KNOWN_RESOLUTIONS.has(c.resolution)) return true;
  if (c.needsReview || c.resolvedAt == null) return true;
  return asOf ? c.resolvedAt.getTime() >= asOf.getTime() : false;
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
 * unless the newest time is shared or the newest member is itself below the
 * relevance floor (then neither side is adopted automatically).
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
  if (top[0].relevance + 1e-9 < RELEVANCE_FLOOR) {
    return { adoptedRef: null, needsHuman: true, reason: 'adopted_below_floor' };
  }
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
 * Build selection units from knowledge candidates. Every candidate reachable
 * through unresolved contradictions joins one group (all its contradictions).
 * A group touching a partner that could not be read (missing, rejected, after
 * asOf, beyond the fetch caps) is withheld entirely, because showing only one
 * side would adopt it unseen. A side discarded by keep_a / keep_b is never
 * used, but an unresolved link to it still sends its group to a person.
 *
 * @param candidates - Knowledge candidates in rank order. / 候補
 * @param rows - Contradictions touching them (either side). / 食い違い
 * @param partners - Loaded partner rows not among the candidates. / 相手の行
 * @param asOf - Optional cut-off. / 時点
 * @param opts - incompleteIds: entries whose contradictions were not all read. / 読み切れなかった知識
 * @returns Units, withheld refs and refs that could not be read. / 単位・保留・読めない相手
 */
export function buildKnowledgeUnits(
  candidates: EvidenceItem[],
  rows: ContradictionRow[],
  partners: Map<number, EvidenceItem>,
  asOf?: Date,
  opts: { incompleteIds?: ReadonlySet<number> } = {},
): { units: EvidenceUnit[]; withheld: string[]; missing: string[] } {
  const discarded = discardedIds(rows, asOf);
  const live = candidates.filter((c) => !discarded.has(c.id));
  const all = new Map<number, EvidenceItem>(candidates.map((c) => [c.id, c]));
  const lookup = (id: number) => all.get(id) ?? partners.get(id);
  const incomplete = opts.incompleteIds ?? new Set<number>();
  const open = visible(rows, asOf)
    .filter((c) => isUnresolvedAt(c, asOf) && c.entryAId !== c.entryBId)
    .sort((x, y) => x.id - y.id);
  const adj = new Map<number, ContradictionRow[]>();
  for (const c of open) {
    adj.set(c.entryAId, [...(adj.get(c.entryAId) ?? []), c]);
    adj.set(c.entryBId, [...(adj.get(c.entryBId) ?? []), c]);
  }
  const done = new Set<number>();
  const units: EvidenceUnit[] = [];
  const withheld: string[] = [];
  const missing: string[] = [];
  for (const cand of live) {
    if (done.has(cand.id)) continue;
    if (!adj.has(cand.id) && !incomplete.has(cand.id)) {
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
    if (found.some((m) => !m) || ids.some((id) => incomplete.has(id))) {
      for (const m of found) if (m) withheld.push(m.ref);
      for (const id of ids) if (!lookup(id) || incomplete.has(id)) missing.push(`K-${id}`);
      continue;
    }
    const items = found as EvidenceItem[];
    const rank = (m: EvidenceItem) => {
      const r = candidates.findIndex((c) => c.id === m.id);
      return r < 0 ? candidates.length + m.id : r;
    };
    const members = [...items].sort((a, b) => rank(a) - rank(b));
    const sortedEdges = [...edges.values()].sort((x, y) => x.id - y.id);
    const pairs = sortedEdges.map(
      (c) => [lookup(c.entryAId)!, lookup(c.entryBId)!] as [EvidenceItem, EvidenceItem],
    );
    // NOTE: a side rejected by keep_a / keep_b is never adopted, and its
    // remaining unresolved link is not treated as settled either (CX7).
    const decision: Decision = members.some((m) => discarded.has(m.id))
      ? { adoptedRef: null, needsHuman: true, reason: 'discarded_link' }
      : sortedEdges.some(
            (c) =>
              c.resolution != null &&
              (c.needsReview || c.resolvedAt == null || !KNOWN_RESOLUTIONS.has(c.resolution)),
          )
        ? { adoptedRef: null, needsHuman: true, reason: 'resolution_uncertain' }
        : decideGroup(members, pairs);
    units.push({
      kind: 'group',
      group: { contradictionIds: sortedEdges.map((c) => c.id), members, ...decision },
    });
  }
  return { units, withheld, missing: [...new Set(missing)] };
}
