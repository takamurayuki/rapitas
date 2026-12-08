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
import { createLogger } from '../../../config/logger';
import { gatherKnowledge, KNOWLEDGE_RECALL_LIMIT } from './evidence-knowledge';
import { EVIDENCE_LIMITS, RELEVANCE_FLOOR, selectUnits, unitRelevance } from './evidence-relevance';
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

// NOTE: re-exported so existing importers of this module keep working after the split.
export { KNOWLEDGE_RECALL_LIMIT };
/** Character cap of the rendered evidence per decision kind. */
export const EVIDENCE_MAX_CHARS: Readonly<Record<DecisionKind, number>> = {
  question: 6000,
  task_draft: 2000,
  status: 6000,
  coordination: 6000,
};

/** Prefix of the line naming knowledge left out for an unreadable contradiction partner. */
export const WITHHELD_PREFIX = '食い違いの相手を読めないため使わなかった知識: ';

const singles = (items: EvidenceItem[]): EvidenceUnit[] =>
  items.map((item) => ({ kind: 'single', item }));

/**
 * Gather, rank and render the evidence for one ラピ decision.
 *
 * @param target - What the decision is about. / 判断の対象
 * @param opts - Clock (tests); `record: false` writes no recall record. / 現在時刻と記録の有無
 * @returns Evidence bundle (status ok / none / unavailable). / 根拠
 */
export async function gatherDecisionEvidence(
  target: DecisionTarget,
  opts: { now?: Date; record?: boolean } = {},
): Promise<EvidenceBundle> {
  const started = Date.now();
  const now = opts.now ?? new Date();
  const sq = {
    text: target.text,
    themeId: target.themeId,
    taskId: target.taskId,
    asOf: target.asOf,
    excludeTransitionId: target.excludeTransitionId,
  };
  const [k, d, a, t, e] = await Promise.allSettled([
    gatherKnowledge(target, now),
    fetchDecisionItems(sq),
    fetchAnswerItems(sq),
    fetchSimilarTaskItems(sq),
    fetchEpisodeItems(sq),
  ]);
  const settled = [k, d, a, t, e];
  const names = ['knowledge', 'decision', 'answer', 'task', 'episode'] as const;
  const failedSources = names.filter((_, i) => settled[i].status === 'rejected');
  const failures = failedSources.length;
  for (const s of settled) {
    if (s.status === 'rejected')
      log.warn({ err: s.reason }, '[evidence] a source failed — continuing');
  }
  const val = <T>(s: PromiseSettledResult<T>, empty: T): T =>
    s.status === 'fulfilled' ? s.value : empty;
  const knowledge = val(k, {
    units: [],
    hits: [],
    withheld: [] as string[],
    missing: [] as string[],
  });
  const picks = [
    selectUnits(knowledge.units, EVIDENCE_LIMITS.knowledge),
    selectUnits(singles([...val(d, []), ...val(a, [])]), EVIDENCE_LIMITS.decision),
    selectUnits(singles(val(t, [])), EVIDENCE_LIMITS.task),
    selectUnits(singles(val(e, [])), EVIDENCE_LIMITS.episode),
  ];
  const selected = picks.flatMap((p) => p.kept);
  const status = selected.length > 0 ? 'ok' : failures > 0 ? 'unavailable' : 'none';
  const withheld = knowledge.withheld;
  const missing = knowledge.missing;
  const conflictNote =
    withheld.length > 0
      ? `${WITHHELD_PREFIX}${withheld.join('・')}（読めない相手: ${missing.join('・') || '不明'}）`
      : '';
  const footer = [
    conflictNote,
    k.status === 'rejected' && status === 'ok' ? '過去の知識を取得できませんでした' : '',
  ]
    .filter(Boolean)
    .join('\n');
  const rendered = renderEvidence(selected, status, {
    maxChars: EVIDENCE_MAX_CHARS[target.kind],
    now,
    footer,
  });
  const units = rendered.kept;
  // NOTE: needsHuman is decided from every knowledge unit that clears the
  // floor, BEFORE the count and character caps, so a contradiction that must
  // go to a person is never lost to trimming (CX3). A withheld group (partner
  // unreadable) also goes to a person (F1).
  const needsHuman =
    withheld.length > 0 ||
    knowledge.units.some(
      (u) => u.kind === 'group' && u.group.needsHuman && unitRelevance(u) + 1e-9 >= RELEVANCE_FLOOR,
    );
  const bundle: EvidenceBundle = {
    status,
    units,
    needsHuman,
    withheld,
    missing,
    failedSources: [...failedSources],
    recorded: false,
    text: rendered.text,
    belowFloor: picks.reduce((n, p) => n + p.belowFloor, 0),
    droppedByLimit: picks.reduce((n, p) => n + p.droppedByLimit, 0),
    droppedByChars: rendered.droppedByChars,
  };
  // Awaited: a failed write is reported on the bundle, never assumed recorded.
  if (opts.record !== false) {
    bundle.recorded = await recordEvidenceAttempt(
      target,
      bundle,
      knowledge.hits,
      failures,
      Date.now() - started,
    );
  }
  return bundle;
}
