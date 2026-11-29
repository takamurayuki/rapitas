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
import { buildKnowledgeUnits, knowledgeDate } from './evidence-conflicts';
import {
  loadConflictGraph,
  MAX_CONFLICT_HOPS,
  MAX_CONFLICT_PARTNERS,
  MAX_CONFLICT_ROWS,
} from './evidence-conflict-fetch';
import { scoreTexts } from './evidence-scoring';
import { RELEVANCE_FLOOR, knowledgeRelevance } from './evidence-relevance';
import type { DecisionTarget, EvidenceItem, EvidenceUnit } from './evidence-types';

const log = createLogger('assistant:evidence');

/**
 * Knowledge hits requested from hybrid recall before the weighted relevance,
 * floor and cap are applied. Deliberately wider than the 5 that are kept: an
 * RRF rank of 16 can still be the best weighted relevance (R2).
 */
export const KNOWLEDGE_RECALL_LIMIT = 60;
/** Facet rows indexed lazily per decision. */
const FACET_INDEX_PER_CALL = 50;
export { MAX_CONFLICT_HOPS, MAX_CONFLICT_PARTNERS, MAX_CONFLICT_ROWS };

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
  /** Candidate refs (clearing the floor) withheld because a contradiction could not be read. */
  withheld: string[];
  /** Refs of contradiction partners that could not be read. */
  missing: string[];
}

type MetaRow = { createdAt: Date; updatedAt: Date; sourceType: string; sourceRef: string | null };

/** Display date: a lesson shows its own date, other knowledge its updatedAt. */
function dateOf(m: MetaRow, asOf?: Date): Date {
  const lesson =
    m.sourceType === 'supervisor_lesson' ? LESSON_DATE_RE.exec(m.sourceRef ?? '') : null;
  return lesson
    ? new Date(`${lesson[1]}T00:00:00Z`)
    : knowledgeDate(m.createdAt, m.updatedAt, asOf);
}

/**
 * Structural candidates. With `asOf` the facet index is NOT used: it is
 * derived from current plans and transitions, i.e. from the future (T3).
 */
async function structuralScope(
  t: DecisionTarget,
  allIds: number[],
  rewritten: Set<number>,
): Promise<{ scope: Set<number> | null; matchedTypes: Map<number, number> }> {
  if (t.asOf) {
    return { scope: new Set(allIds.filter((id) => !rewritten.has(id))), matchedTypes: new Map() };
  }
  const store = getFacetDb();
  await indexPendingFacets({
    db: prisma as unknown as FacetReadDb,
    store,
    allIds,
    limit: FACET_INDEX_PER_CALL,
  }).catch((err: unknown) => log.warn({ err }, '[evidence] facet indexing failed — continuing'));
  const { candidateIds, matchedTypes } = resolveCandidates(store, targetFacets(t), allIds);
  return { scope: candidateIds, matchedTypes };
}

/**
 * Knowledge (incl. supervisor lessons and concerns) as units for one decision.
 *
 * @param t - Decision target. / 判断の対象
 * @returns Units, raw hits, withheld and unreadable refs. / 単位・検索結果・保留・読めない相手
 * @throws When a query fails (incl. the contradiction lookup); the caller marks the source failed. / 照会失敗時
 */
export async function gatherKnowledge(t: DecisionTarget): Promise<KnowledgeResult> {
  const asOf = t.asOf;
  // NOTE: with asOf, rows updated at/after it carry content that did not exist
  // then; they are excluded rather than shown with their creation date (T2).
  const timeFilter = asOf ? { createdAt: { lt: asOf }, updatedAt: { lt: asOf } } : {};
  const all = await prisma.knowledgeEntry.findMany({
    where: { validationStatus: { not: 'rejected' }, ...timeFilter },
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
  const { scope, matchedTypes } = await structuralScope(t, allIds, rewritten);

  const hits = await searchKnowledgeHybrid({
    query: t.text,
    limit: KNOWLEDGE_RECALL_LIMIT,
    ...(scope ? { candidateIds: scope } : {}),
  });
  if (hits.length === 0) return { units: [], hits, withheld: [], missing: [] };
  const meta = await prisma.knowledgeEntry.findMany({
    where: { id: { in: hits.map((h) => h.id) } },
    select: { id: true, createdAt: true, updatedAt: true, sourceType: true, sourceRef: true },
  });
  const metaById = new Map(meta.map((m) => [m.id, m]));
  const items: EvidenceItem[] = [];
  for (const h of hits) {
    const m = metaById.get(h.id);
    if (!m || rewritten.has(h.id)) continue;
    if (asOf && (m.createdAt >= asOf || m.updatedAt >= asOf)) continue;
    items.push({
      ref: `K-${h.id}`,
      source: 'knowledge',
      id: h.id,
      title: h.title,
      body: h.content,
      at: dateOf(m, asOf),
      // NOTE: display and comparison times are kept apart (a lesson shows its own date, D1-5).
      comparedAt: knowledgeDate(m.createdAt, m.updatedAt, asOf),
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
  const graph = await loadConflictGraph(
    items.map((i) => i.id),
    { asOf, excluded: rewritten },
  );
  // Partners are comparison material: their relevance is actually computed
  // (lexical + structure, no vector) and recorded, never assumed (CX5).
  const scores = scoreTexts(
    t.text,
    graph.partners.map((p) => ({ id: p.id, text: `${p.title}\n${p.content}` })),
  );
  const partners = new Map<number, EvidenceItem>();
  for (const r of graph.partners) {
    const lexicalScore = scores.get(r.id) ?? 0;
    partners.set(r.id, {
      ref: `K-${r.id}`,
      source: 'knowledge',
      id: r.id,
      title: r.title,
      body: r.content,
      at: dateOf(r, asOf),
      comparedAt: knowledgeDate(r.createdAt, r.updatedAt, asOf),
      channel: lexicalScore > 0 ? 'lexical' : 'none',
      validationStatus: r.validationStatus,
      supervisorLesson: r.sourceType === 'supervisor_lesson',
      ...knowledgeRelevance({
        similarity: 0,
        lexicalScore,
        matchedFacetTypes: matchedTypes.get(r.id) ?? 0,
      }),
    });
  }
  const built = buildKnowledgeUnits(items, graph.contradictions, partners, asOf, {
    incompleteIds: graph.incompleteIds,
  });
  const relevant = new Set(
    items.filter((i) => i.relevance + 1e-9 >= RELEVANCE_FLOOR).map((i) => i.ref),
  );
  const withheld = built.withheld.filter((r) => relevant.has(r));
  return { units: built.units, hits, withheld, missing: withheld.length > 0 ? built.missing : [] };
}
