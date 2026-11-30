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

/** Why an item is in the evidence: used alone, adopted / rejected / undecided in a conflict group. */
function roleOf(
  item: EvidenceItem,
  unit: EvidenceUnit,
): 'single' | 'adopted' | 'rejected' | 'needs_human' {
  if (unit.kind === 'single') return 'single';
  if (unit.group.needsHuman) return 'needs_human';
  return unit.group.adoptedRef === item.ref ? 'adopted' : 'rejected';
}

/**
 * Record ONE `memory_recall_attempt` (source `rapi`) per decision with every
 * used item's relevance parts and why it was used. Awaited so a failed write
 * is reported (returns false) instead of being assumed recorded.
 *
 * @param target - Decision target. / 判断の対象
 * @param bundle - Gathered evidence. / 根拠
 * @param hits - Hybrid hits (for candidate counts). / 検索結果
 * @param failedSources - Number of failed sources. / 失敗した出どころ数
 * @param durationMs - Elapsed time. / 所要時間
 * @returns Whether the row was written. / 記録できたか
 */
export async function recordEvidenceAttempt(
  target: DecisionTarget,
  bundle: EvidenceBundle,
  hits: HybridHit[],
  failedSources: number,
  durationMs: number,
): Promise<boolean> {
  const sims = hits.map((h) => h.similarity).filter((s) => s > 0);
  const lex = hits.map((h) => h.lexicalScore).filter((s): s is number => s != null);
  const items = bundle.units.flatMap((u) =>
    (u.kind === 'single' ? [u.item] : u.group.members).map((i) => ({
      ref: i.ref,
      relevance: i.relevance,
      vecRel: i.vecRel,
      lexRel: i.lexRel,
      facetRel: i.facetRel,
      channel: i.channel,
      role: roleOf(i, u),
    })),
  );
  try {
    await appendEvent({
      eventType: 'memory_recall_attempt',
      correlationId: target.taskId != null ? `task_${target.taskId}` : undefined,
      payload: {
        source: 'rapi',
        decisionKind: target.kind,
        taskId: target.taskId ?? null,
        status: bundle.status,
        needsHuman: bundle.needsHuman,
        returned: items.length,
        topSimilarity: sims.length > 0 ? Math.max(...sims) : null,
        topLexical: lex.length > 0 ? Math.max(...lex) : null,
        vectorCandidates: hits.filter((h) => h.channel !== 'lexical').length,
        lexicalCandidates: hits.filter((h) => h.channel !== 'vector').length,
        items,
        withheld: bundle.withheld,
        missing: bundle.missing,
        belowFloor: bundle.belowFloor,
        droppedByLimit: bundle.droppedByLimit,
        droppedByChars: bundle.droppedByChars,
        failedSources,
        failedSourceNames: bundle.failedSources,
        asOf: target.asOf?.toISOString() ?? null,
        durationMs,
      },
    });
    return true;
  } catch (err) {
    log.warn({ err }, '[evidence] failed to record memory_recall_attempt — reported on the bundle');
    return false;
  }
}
