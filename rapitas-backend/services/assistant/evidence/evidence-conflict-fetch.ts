/**
 * evidence-conflict-fetch
 *
 * Loads the contradiction graph around ラピ's knowledge candidates (task 1606):
 * follows unresolved KnowledgeContradiction links hop by hop, bounded by hops,
 * partner rows and contradiction rows. Whatever could not be read completely
 * is reported as incomplete so the group is withheld, never decided blind.
 * NOT responsible for deciding groups (evidence-conflicts.ts).
 */
import { prisma } from '../../../config/database';
import { isUnresolvedAt, type ContradictionRow } from './evidence-conflicts';

/** Contradiction links followed from the candidates; further partners stay unread (withheld). */
export const MAX_CONFLICT_HOPS = 3;
/** Partner rows loaded per decision; the rest stay unread (withheld). */
export const MAX_CONFLICT_PARTNERS = 30;
/** Contradiction rows read per decision; beyond it the frontier is incomplete. */
export const MAX_CONFLICT_ROWS = 100;

/** A KnowledgeEntry row as read for a partner. */
export interface PartnerRow {
  id: number;
  title: string;
  content: string;
  createdAt: Date;
  updatedAt: Date;
  validationStatus: string;
  sourceType: string;
  sourceRef: string | null;
}

/** The loaded graph. */
export interface ConflictGraph {
  contradictions: ContradictionRow[];
  partners: PartnerRow[];
  /** Entry ids whose contradictions or partners were cut by the caps. */
  incompleteIds: Set<number>;
}

const CONTRADICTION_SELECT = {
  id: true,
  entryAId: true,
  entryBId: true,
  resolution: true,
  resolvedAt: true,
  needsReview: true,
  createdAt: true,
} as const;

const PARTNER_SELECT = {
  id: true,
  title: true,
  content: true,
  createdAt: true,
  updatedAt: true,
  validationStatus: true,
  sourceType: true,
  sourceRef: true,
} as const;

/**
 * Read the contradiction graph around the candidates.
 *
 * @param ids - Candidate entry ids. / 候補の知識ID
 * @param opts - asOf (rows must predate it) and ids whose content is unusable. / 時点と除外
 * @returns Contradictions, readable partners and incomplete ids. / 食い違いの組・相手・読み切れなかったID
 * @throws When a query fails; the caller treats the knowledge source as failed. / 照会失敗時
 */
export async function loadConflictGraph(
  ids: number[],
  opts: { asOf?: Date; excluded?: ReadonlySet<number> } = {},
): Promise<ConflictGraph> {
  const { asOf } = opts;
  const excluded = opts.excluded ?? new Set<number>();
  // NOTE: with asOf a row updated at/after it holds content that did not exist then.
  const timeFilter = asOf ? { createdAt: { lt: asOf }, updatedAt: { lt: asOf } } : {};
  const contradictions = new Map<number, ContradictionRow>();
  const partners: PartnerRow[] = [];
  const incompleteIds = new Set<number>();
  const seen = new Set<number>(ids);
  let frontier = ids;
  for (let hop = 0; hop < MAX_CONFLICT_HOPS && frontier.length > 0; hop++) {
    const budget = MAX_CONFLICT_ROWS - contradictions.size;
    if (budget <= 0) {
      for (const id of frontier) incompleteIds.add(id);
      break;
    }
    const found = (await prisma.knowledgeContradiction.findMany({
      where: { OR: [{ entryAId: { in: frontier } }, { entryBId: { in: frontier } }] },
      select: CONTRADICTION_SELECT,
      orderBy: { id: 'asc' },
      take: budget + 1,
    })) as ContradictionRow[];
    if (found.length > budget) for (const id of frontier) incompleteIds.add(id);
    const next: number[] = [];
    for (const c of found.slice(0, budget)) {
      contradictions.set(c.id, c);
      const linked = isUnresolvedAt(c, asOf) && (!asOf || c.createdAt < asOf);
      for (const id of [c.entryAId, c.entryBId]) {
        if (linked && !seen.has(id)) {
          seen.add(id);
          next.push(id);
        }
      }
    }
    // Partners of the last hop stay unread on purpose: their own links are unknown.
    if (next.length === 0 || hop === MAX_CONFLICT_HOPS - 1) break;
    const room = MAX_CONFLICT_PARTNERS - partners.length;
    const toLoad = next.slice(0, Math.max(0, room));
    if (toLoad.length === 0) break;
    const rows = (await prisma.knowledgeEntry.findMany({
      where: { id: { in: toLoad }, validationStatus: { not: 'rejected' }, ...timeFilter },
      select: PARTNER_SELECT,
    })) as PartnerRow[];
    for (const r of rows) if (!excluded.has(r.id)) partners.push(r);
    const loaded = new Set(partners.map((p) => p.id));
    frontier = toLoad.filter((id) => loaded.has(id));
  }
  return { contradictions: [...contradictions.values()], partners, incompleteIds };
}
