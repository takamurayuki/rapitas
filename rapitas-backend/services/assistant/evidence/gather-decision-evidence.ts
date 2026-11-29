/**
 * gather-decision-evidence
 *
 * The single entry point ラピ uses to read past knowledge before a decision
 * (answering a question, drafting a task, explaining status, coordinating).
 * Narrows the KB with the structural facet index, ranks with hybrid recall,
 * reads past decisions / answers / similar-task bounces / episodes, applies
 * the relevance floor and caps, handles contradictions, honours `asOf`, renders
 * within a character cap and records ONE `memory_recall_attempt` (source
 * `rapi`) with every item's relevance.
 * NOT responsible for calling a model (answer-question.ts) or for outcome
 * reinforcement (never calls recordRetrieval — ラピ must not train the KB).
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
import { buildKnowledgeUnits, knowledgeDate, type ContradictionRow } from './evidence-conflicts';
import { EVIDENCE_LIMITS, knowledgeRelevance, selectUnits } from './evidence-relevance';
import { renderEvidence } from './evidence-render';
import { recordEvidenceAttempt } from './evidence-telemetry';
import {
  fetchAnswerItems,
  fetchDecisionItems,
  fetchEpisodeItems,
  fetchSimilarTaskItems,
} from './evidence-sources';
import type {
  DecisionKind,
  DecisionTarget,
  EvidenceBundle,
  EvidenceItem,
  EvidenceUnit,
} from './evidence-types';

const log = createLogger('assistant:evidence');

/** Knowledge hits requested from hybrid recall before the floor / cap. */
export const KNOWLEDGE_RECALL_LIMIT = 15;
/** Facet rows indexed lazily per decision. */
const FACET_INDEX_PER_CALL = 50;
/** Character cap of the rendered evidence per decision kind. */
export const EVIDENCE_MAX_CHARS: Readonly<Record<DecisionKind, number>> = {
  question: 6000,
  task_draft: 2000,
  status: 6000,
  coordination: 6000,
};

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

interface KnowledgeResult {
  units: EvidenceUnit[];
  hits: HybridHit[];
}

/** Knowledge (incl. supervisor lessons and concerns) as units. */
async function gatherKnowledge(t: DecisionTarget): Promise<KnowledgeResult> {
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
  if (hits.length === 0) return { units: [], hits };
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
  const contradictions = (await prisma.knowledgeContradiction.findMany({
    where: { OR: [{ entryAId: { in: ids } }, { entryBId: { in: ids } }] },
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
  const partnerIds = [
    ...new Set(
      contradictions.flatMap((c) => [c.entryAId, c.entryBId]).filter((id) => !ids.includes(id)),
    ),
  ];
  const partners = new Map<number, EvidenceItem>();
  if (partnerIds.length > 0) {
    const rows = await prisma.knowledgeEntry.findMany({
      where: { id: { in: partnerIds }, validationStatus: { not: 'rejected' }, ...createdBefore },
      select: {
        id: true,
        title: true,
        content: true,
        createdAt: true,
        updatedAt: true,
        validationStatus: true,
        sourceType: true,
        sourceRef: true,
      },
    });
    for (const r of rows) {
      if (rewritten.has(r.id)) continue;
      partners.set(r.id, {
        ref: `K-${r.id}`,
        source: 'knowledge',
        id: r.id,
        title: r.title,
        body: r.content,
        at: dateOf(r),
        channel: 'none',
        validationStatus: r.validationStatus,
        supervisorLesson: r.sourceType === 'supervisor_lesson',
        relevance: 0,
        vecRel: 0,
        lexRel: 0,
        facetRel: 0,
      });
    }
  }
  return { units: buildKnowledgeUnits(items, contradictions, partners, asOf), hits };
}

const singles = (items: EvidenceItem[]): EvidenceUnit[] =>
  items.map((item) => ({ kind: 'single', item }));

/**
 * Gather, rank and render the evidence for one ラピ decision.
 *
 * @param target - What the decision is about. / 判断の対象
 * @param opts - Optional clock (tests). / 現在時刻
 * @returns Evidence bundle (status ok / none / unavailable). / 根拠
 */
export async function gatherDecisionEvidence(
  target: DecisionTarget,
  opts: { now?: Date } = {},
): Promise<EvidenceBundle> {
  const started = Date.now();
  const sq = {
    text: target.text,
    themeId: target.themeId,
    taskId: target.taskId,
    asOf: target.asOf,
    excludeTransitionId: target.excludeTransitionId,
  };
  const [k, d, a, t, e] = await Promise.allSettled([
    gatherKnowledge(target),
    fetchDecisionItems(sq),
    fetchAnswerItems(sq),
    fetchSimilarTaskItems(sq),
    fetchEpisodeItems(sq),
  ]);
  const settled = [k, d, a, t, e];
  const failures = settled.filter((s) => s.status === 'rejected').length;
  for (const s of settled) {
    if (s.status === 'rejected')
      log.warn({ err: s.reason }, '[evidence] a source failed — continuing');
  }
  const val = <T>(s: PromiseSettledResult<T>, empty: T): T =>
    s.status === 'fulfilled' ? s.value : empty;
  const knowledge = val(k, { units: [], hits: [] });
  const picks = [
    selectUnits(knowledge.units, EVIDENCE_LIMITS.knowledge),
    selectUnits(singles([...val(d, []), ...val(a, [])]), EVIDENCE_LIMITS.decision),
    selectUnits(singles(val(t, [])), EVIDENCE_LIMITS.task),
    selectUnits(singles(val(e, [])), EVIDENCE_LIMITS.episode),
  ];
  const selected = picks.flatMap((p) => p.kept);
  const status =
    failures === settled.length ? 'unavailable' : selected.length === 0 ? 'none' : 'ok';
  const rendered = renderEvidence(selected, status, {
    maxChars: EVIDENCE_MAX_CHARS[target.kind],
    now: opts.now ?? new Date(),
  });
  const units = rendered.kept;
  const bundle: EvidenceBundle = {
    status,
    units,
    needsHuman: units.some((u) => u.kind === 'pair' && u.pair.needsHuman),
    text: rendered.text,
    belowFloor: picks.reduce((n, p) => n + p.belowFloor, 0),
    droppedByLimit: picks.reduce((n, p) => n + p.droppedByLimit, 0),
    droppedByChars: rendered.droppedByChars,
  };
  recordEvidenceAttempt(target, bundle, knowledge.hits, failures, Date.now() - started);
  return bundle;
}
