/**
 * evidence-conflicts
 *
 * Turns KnowledgeContradiction rows into evidence units (operator decision
 * D1-5): an unresolved pair is shown with BOTH sides as one slot; the newer
 * `updatedAt` wins unless both are validated or the times are equal, in which
 * case a human decides. Resolved keep_a / keep_b drop the discarded side.
 * Pure functions only. NOT responsible for loading the rows.
 */
import type { EvidenceItem, EvidenceUnit, ConflictPair } from './evidence-types';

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

/**
 * Decide one unresolved pair. The both-validated check runs FIRST so two
 * verified entries are never settled by date.
 *
 * @param a - One side. / 片方
 * @param b - Other side. / もう片方
 * @returns Adopted ref (or null), whether a human must decide, and why. / 判定
 */
export function decidePair(
  a: EvidenceItem,
  b: EvidenceItem,
): Pick<ConflictPair, 'adoptedRef' | 'needsHuman' | 'reason'> {
  if (a.validationStatus === 'validated' && b.validationStatus === 'validated') {
    return { adoptedRef: null, needsHuman: true, reason: 'both_validated' };
  }
  const diff = a.at.getTime() - b.at.getTime();
  if (diff === 0) return { adoptedRef: null, needsHuman: true, reason: 'same_time' };
  return { adoptedRef: diff > 0 ? a.ref : b.ref, needsHuman: false, reason: 'newer' };
}

/**
 * Build selection units from knowledge candidates: discarded sides removed,
 * each candidate in an unresolved pair joined with its partner (from the
 * candidates or the loaded partner rows) into one unit.
 *
 * @param candidates - Knowledge candidates in rank order. / 候補
 * @param rows - Contradictions touching them (either side). / 食い違い
 * @param partners - Loaded partner rows not among the candidates. / 相手の行
 * @param asOf - Optional cut-off. / 時点
 * @returns Units (singles and pairs). / 単位
 */
export function buildKnowledgeUnits(
  candidates: EvidenceItem[],
  rows: ContradictionRow[],
  partners: Map<number, EvidenceItem>,
  asOf?: Date,
): EvidenceUnit[] {
  const discarded = discardedIds(rows, asOf);
  const live = candidates.filter((c) => !discarded.has(c.id));
  const byId = new Map(live.map((c) => [c.id, c]));
  const open = visible(rows, asOf)
    .filter((c) => isUnresolvedAt(c, asOf))
    .sort((x, y) => x.id - y.id);
  const used = new Set<number>();
  const units: EvidenceUnit[] = [];
  for (const cand of live) {
    if (used.has(cand.id)) continue;
    let paired: EvidenceUnit | null = null;
    for (const c of open) {
      if (c.entryAId !== cand.id && c.entryBId !== cand.id) continue;
      const otherId = c.entryAId === cand.id ? c.entryBId : c.entryAId;
      if (otherId === cand.id || used.has(otherId) || discarded.has(otherId)) continue;
      const other = byId.get(otherId) ?? partners.get(otherId);
      if (!other) continue;
      paired = {
        kind: 'pair',
        pair: { contradictionId: c.id, first: cand, second: other, ...decidePair(cand, other) },
      };
      used.add(otherId);
      break;
    }
    used.add(cand.id);
    units.push(paired ?? { kind: 'single', item: cand });
  }
  return units;
}
