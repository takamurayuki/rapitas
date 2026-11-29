/**
 * evidence-knowledge
 *
 * The knowledge-base part of ラピ's decision evidence (task 1606): structural
 * narrowing, hybrid recall, relevance, the asOf cut-off, and the
 * contradiction groups (followed across every unresolved link, bounded).
 * NOT responsible for the other sources, rendering or telemetry.
 */
import { prisma } from '../../../config/database';
import { createLogger } from '../../../config/logger';
import { searchKnowledgeHybrid, type HybridHit } from '../../memory/recall/hybrid-search';
import {
  getFacetDb,
  indexPendingFacets,
  resolveCandidates,
  type FacetReadDb,
} from '../../memory/recall/facet-index';
import { dedupeFacets, pathFacets, type Facet } from '../../memory/recall/facet-derive';
import {
  buildKnowledgeUnits,
  isUnresolvedAt,
  knowledgeDate,
  type ContradictionRow,
} from './evidence-conflicts';
import { RELEVANCE_FLOOR, knowledgeRelevance } from './evidence-relevance';
import type { DecisionTarget, EvidenceItem, EvidenceUnit } from './evidence-types';

const log = createLogger('assistant:evidence');

/** Knowledge hits requested from hybrid recall before the floor / cap. */
export const KNOWLEDGE_RECALL_LIMIT = 15;
/** Facet rows indexed lazily per decision. */
const FACET_INDEX_PER_CALL = 50;
/** Contradiction links followed from the candidates; further partners stay unread (withheld). */
export const MAX_CONFLICT_HOPS = 3;

const LESSON_DATE_RE = /(\d{4}-\d{2}-\d{2})/;

/** Facets describing the decision target. */
function targetFacets(t: DecisionTarget): Facet[] {
  const out: Facet[] = [];
  if (t.themeId != null) out.push({ type: 'theme', value: String(t.themeId) });
  if (t.taskId != null) out.push({ type: 'task', value: String(t.taskId) });
  for (const f of t.files ?? []) out.push(...pathFacets(f));
  if (t.questionKind) out.push({ type: 'question_kind', value: t.questionKind });
  return dedupeFacets(out);
}

/** Knowledge part of the evidence. */
export interface KnowledgeResult {
  units: EvidenceUnit[];
  hits: HybridHit[];
  /** Refs (clearing the floor) withheld because a contradiction partner could not be read. */
  withheld: string[];
}

/**
 * Knowledge (incl. supervisor lessons and concerns) as units for one decision.
 *
 * @param t - Decision target. / 判断の対象
 * @returns Units, raw hits and withheld refs. / 単位・検索結果・保留
 */
export async function gatherKnowledge(t: DecisionTarget): Promise<KnowledgeResult> {
  const asOf = t.asOf;
  const createdBefore = asOf ? { createdAt: { lt: asOf } } : {};
  const all = await prisma.knowledgeEntry.findMany({
    where: { validationStatus: { not: 'rejected' }, ...createdBefore },
    select: { id: true },
  });
  const allIds = all.map((r) => r.id);
  // NOTE: an entry re-consolidated at/after asOf has content that did not exist then.
  const rewritten = asOf
    ? new Set(
        (
          await prisma.knowledgeReconsolidation.findMany({
            where: { createdAt: { gte: asOf } },
            select: { entryId: true },
          })
        ).map((r) => r.entryId),
      )
    : new Set<number>();
  const store = getFacetDb();
  await indexPendingFacets({
    db: prisma as unknown as FacetReadDb,
    store,
    allIds,
    limit: FACET_INDEX_PER_CALL,
  }).catch((err: unknown) => log.warn({ err }, '[evidence] facet indexing failed — continuing'));
  const { candidateIds, matchedTypes } = resolveCandidates(store, targetFacets(t), allIds);
  let scope: Set<number> | null = candidateIds;
  if (asOf || rewritten.size > 0)
    scope = new Set([...(scope ?? allIds)].filter((id) => !rewritten.has(id)));

  const hits = await searchKnowledgeHybrid({
    query: t.text,
    limit: KNOWLEDGE_RECALL_LIMIT,
    ...(scope ? { candidateIds: scope } : {}),
  });
  if (hits.length === 0) return { units: [], hits, withheld: [] };
  const meta = await prisma.knowledgeEntry.findMany({
    where: { id: { in: hits.map((h) => h.id) } },
    select: { id: true, createdAt: true, updatedAt: true, sourceType: true, sourceRef: true },
  });
  const metaById = new Map(meta.map((m) => [m.id, m]));
  const dateOf = (m: {
    createdAt: Date;
    updatedAt: Date;
    sourceType: string;
    sourceRef: string | null;
  }) => {
    const lesson =
      m.sourceType === 'supervisor_lesson' ? LESSON_DATE_RE.exec(m.sourceRef ?? '') : null;
    return lesson
      ? new Date(`${lesson[1]}T00:00:00Z`)
      : knowledgeDate(m.createdAt, m.updatedAt, asOf);
  };
  // NOTE: a lesson SHOWS its own date but is compared by updatedAt like any
  // other knowledge (D1-5), so display and comparison times are kept apart.
  const comparedOf = (m: { createdAt: Date; updatedAt: Date }) =>
    knowledgeDate(m.createdAt, m.updatedAt, asOf);
  const items: EvidenceItem[] = [];
  for (const h of hits) {
    const m = metaById.get(h.id);
    if (!m || (asOf && m.createdAt >= asOf)) continue;
    items.push({
      ref: `K-${h.id}`,
      source: 'knowledge',
      id: h.id,
      title: h.title,
      body: h.content,
      at: dateOf(m),
      comparedAt: comparedOf(m),
      channel: h.channel,
      validationStatus: h.validationStatus,
      supervisorLesson: m.sourceType === 'supervisor_lesson',
      ...knowledgeRelevance({
        similarity: h.similarity,
        lexicalScore: h.lexicalScore,
        matchedFacetTypes: matchedTypes.get(h.id) ?? 0,
      }),
    });
  }
  const ids = items.map((i) => i.id);
  const select = {
    id: true,
    title: true,
    content: true,
    createdAt: true,
    updatedAt: true,
    validationStatus: true,
    sourceType: true,
    sourceRef: true,
  } as const;
  const toPartner = (r: {
    id: number;
    title: string;
    content: string;
    createdAt: Date;
    updatedAt: Date;
    validationStatus: string;
    sourceType: string;
    sourceRef: string | null;
  }): EvidenceItem => ({
    ref: `K-${r.id}`,
    source: 'knowledge',
    id: r.id,
    title: r.title,
    body: r.content,
    at: dateOf(r),
    comparedAt: comparedOf(r),
    channel: 'none',
    validationStatus: r.validationStatus,
    supervisorLesson: r.sourceType === 'supervisor_lesson',
    relevance: 0,
    vecRel: 0,
    lexRel: 0,
    facetRel: 0,
  });
  // Follow unresolved contradictions hop by hop so a group is judged on ALL
  // of its links. Beyond the hop cap the next partners stay unread, which
  // makes buildKnowledgeUnits withhold the group instead of deciding blind.
  const contradictions = new Map<number, ContradictionRow>();
  const partners = new Map<number, EvidenceItem>();
  const seen = new Set<number>(ids);
  let frontier = ids;
  for (let hop = 0; hop < MAX_CONFLICT_HOPS && frontier.length > 0; hop++) {
    const found = (await prisma.knowledgeContradiction.findMany({
      where: { OR: [{ entryAId: { in: frontier } }, { entryBId: { in: frontier } }] },
      select: {
        id: true,
        entryAId: true,
        entryBId: true,
        resolution: true,
        resolvedAt: true,
        needsReview: true,
        createdAt: true,
      },
    })) as ContradictionRow[];
    const next: number[] = [];
    for (const c of found) {
      contradictions.set(c.id, c);
      const linked = isUnresolvedAt(c, asOf) && (!asOf || c.createdAt < asOf);
      for (const id of [c.entryAId, c.entryBId]) {
        if (linked && !seen.has(id)) {
          seen.add(id);
          next.push(id);
        }
      }
    }
    if (next.length === 0 || hop === MAX_CONFLICT_HOPS - 1) break;
    const rows = await prisma.knowledgeEntry.findMany({
      where: { id: { in: next }, validationStatus: { not: 'rejected' }, ...createdBefore },
      select,
    });
    for (const r of rows) if (!rewritten.has(r.id)) partners.set(r.id, toPartner(r));
    frontier = next.filter((id) => partners.has(id));
  }
  const built = buildKnowledgeUnits(items, [...contradictions.values()], partners, asOf);
  const relevant = new Set(
    items.filter((i) => i.relevance + 1e-9 >= RELEVANCE_FLOOR).map((i) => i.ref),
  );
  return { units: built.units, hits, withheld: built.withheld.filter((r) => relevant.has(r)) };
}
