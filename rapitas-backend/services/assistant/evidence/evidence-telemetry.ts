/**
 * evidence-telemetry
 *
 * Records ラピ's evidence retrieval in the existing recall table
 * (`memory_recall_attempt`, operator decision D1-6) so "low relevance but used"
 * and "high relevance but wrong" can be reviewed later.
 * NOT responsible for gathering evidence.
 */
import { createLogger } from '../../../config/logger';
import type { HybridHit } from '../../memory/recall/hybrid-search';
import { appendEvent } from '../../memory/timeline';
import type { DecisionTarget, EvidenceBundle, EvidenceItem, EvidenceUnit } from './evidence-types';

const log = createLogger('assistant:evidence');

function flatItems(units: EvidenceUnit[]): EvidenceItem[] {
  return units.flatMap((u) => (u.kind === 'single' ? [u.item] : [u.pair.first, u.pair.second]));
}

/**
 * Record ONE `memory_recall_attempt` (source `rapi`) per decision with every
 * used item's relevance parts. Fire-and-forget: a failed write never blocks.
 *
 * @param target - Decision target. / 判断の対象
 * @param bundle - Gathered evidence. / 根拠
 * @param hits - Hybrid hits (for candidate counts). / 検索結果
 * @param failedSources - Number of failed sources. / 失敗した出どころ数
 * @param durationMs - Elapsed time. / 所要時間
 */
export function recordEvidenceAttempt(
  target: DecisionTarget,
  bundle: EvidenceBundle,
  hits: HybridHit[],
  failedSources: number,
  durationMs: number,
): void {
  const sims = hits.map((h) => h.similarity).filter((s) => s > 0);
  const lex = hits.map((h) => h.lexicalScore).filter((s): s is number => s != null);
  void appendEvent({
    eventType: 'memory_recall_attempt',
    correlationId: target.taskId != null ? `task_${target.taskId}` : undefined,
    payload: {
      source: 'rapi',
      decisionKind: target.kind,
      taskId: target.taskId ?? null,
      status: bundle.status,
      returned: flatItems(bundle.units).length,
      topSimilarity: sims.length > 0 ? Math.max(...sims) : null,
      topLexical: lex.length > 0 ? Math.max(...lex) : null,
      vectorCandidates: hits.filter((h) => h.channel !== 'lexical').length,
      lexicalCandidates: hits.filter((h) => h.channel !== 'vector').length,
      items: flatItems(bundle.units).map((i) => ({
        ref: i.ref,
        relevance: i.relevance,
        vecRel: i.vecRel,
        lexRel: i.lexRel,
        facetRel: i.facetRel,
        channel: i.channel,
      })),
      belowFloor: bundle.belowFloor,
      droppedByLimit: bundle.droppedByLimit,
      droppedByChars: bundle.droppedByChars,
      failedSources,
      asOf: target.asOf?.toISOString() ?? null,
      durationMs,
    },
  }).catch((err: unknown) =>
    log.debug({ err }, '[evidence] failed to record memory_recall_attempt'),
  );
}
