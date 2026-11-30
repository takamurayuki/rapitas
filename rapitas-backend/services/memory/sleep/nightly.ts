/**
 * nightly (knowledge sleep)
 *
 * Runs the three nightly knowledge-sleep stages in series — outcome
 * reconsolidation, stale-reference marking, similar-entry merge — each under
 * its own time budget so one stage's overrun or failure cannot starve the
 * next, and records the run as a `knowledge_sleep_run` timeline event.
 * Not responsible for the stages' logic.
 */
import { createLogger } from '../../../config/logger';
import type { OutcomeReconResult } from './outcome-reconsolidation';
import type { SimilarMergeResult } from './similar-merge';
import type { StaleReferenceResult } from './stale-reference';
import { readSleepLimits } from './sleep-config';

const log = createLogger('memory:sleep');

/** The stages and their bookkeeping, injectable for tests. */
export interface SleepStages {
  readCursor(): Promise<number>;
  recon(deadline: number): Promise<OutcomeReconResult>;
  stale(deadline: number, cursor: number): Promise<StaleReferenceResult>;
  merge(deadline: number): Promise<SimilarMergeResult>;
  record(payload: Record<string, unknown>): Promise<void>;
}

/** A stage's result, or the message of the error it threw. */
type StageOutcome<T> = T | { error: string };

/** What one night did. */
export interface SleepRunSummary {
  recon: StageOutcome<OutcomeReconResult>;
  stale: StageOutcome<StaleReferenceResult>;
  merge: StageOutcome<SimilarMergeResult>;
  staleCursor: number;
  durationMs: number;
}

let running = false;

async function guarded<T>(name: string, fn: () => Promise<T>): Promise<StageOutcome<T>> {
  try {
    return await fn();
  } catch (err) {
    log.error({ err, stage: name }, 'Knowledge sleep stage failed');
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Build the production stages over the shared client.
 *
 * @param now - Reference time. / 基準時刻
 * @returns Stages. / 各段
 */
async function defaultStages(now: Date): Promise<SleepStages> {
  const limits = readSleepLimits();
  const [{ resolveSleepDb }, recon, stale, merge] = await Promise.all([
    import('./sleep-db'),
    import('./outcome-reconsolidation'),
    import('./stale-reference'),
    import('./similar-merge'),
  ]);
  const { db, runTx } = await resolveSleepDb();
  return {
    readCursor: async () => {
      const last = await db.timelineEvent.findFirst({
        where: { eventType: 'knowledge_sleep_run' },
        orderBy: { id: 'desc' },
        select: { payload: true },
      });
      try {
        const c: unknown = last
          ? (JSON.parse(last.payload) as { staleCursor?: unknown }).staleCursor
          : 0;
        return Number.isSafeInteger(c) && (c as number) >= 0 ? (c as number) : 0;
      } catch {
        return 0;
      }
    },
    recon: (deadline) =>
      recon.runOutcomeReconsolidation({
        db,
        runTx,
        now,
        deadline,
        maxUnits: limits.reconMaxUnits,
        windowDays: limits.reconWindowDays,
      }),
    stale: (deadline, cursor) =>
      stale.runStaleReferenceCheck({
        db,
        now,
        deadline,
        cursor,
        maxEntries: limits.staleMaxEntries,
      }),
    merge: (deadline) =>
      merge.runSimilarMerge({
        db,
        runTx,
        now,
        deadline,
        maxClusters: limits.mergeMaxClusters,
        minSimilarity: limits.mergeMinSim,
      }),
    record: async (payload) => {
      const { appendEvent } = await import('../timeline');
      await appendEvent({ eventType: 'knowledge_sleep_run', payload });
    },
  };
}

/**
 * Run one night of knowledge sleep. Returns null when a run is already in
 * progress in this process.
 *
 * @param now - Reference time. / 基準時刻
 * @param override - Replacement stages (tests). / 差し替える段
 * @returns Summary, or null when skipped. / 実行の要約
 */
export async function runKnowledgeSleep(
  now: Date = new Date(),
  override?: SleepStages,
): Promise<SleepRunSummary | null> {
  if (running) {
    log.warn('Knowledge sleep already running — skipped');
    return null;
  }
  running = true;
  const started = Date.now();
  try {
    const limits = readSleepLimits();
    const stages = override ?? (await defaultStages(now));
    const cursor = await stages.readCursor().catch(() => 0);
    // NOTE: each deadline starts when its stage starts, so an overrun upstream
    // never shortens the next stage; the LLM-using merge runs last for that reason.
    const recon = await guarded('recon', () => stages.recon(Date.now() + limits.reconMaxMs));
    const stale = await guarded('stale', () =>
      stages.stale(Date.now() + limits.staleMaxMs, cursor),
    );
    const merge = await guarded('merge', () => stages.merge(Date.now() + limits.mergeMaxMs));
    const staleCursor = 'error' in stale ? cursor : stale.nextCursor;
    const summary: SleepRunSummary = {
      recon,
      stale,
      merge,
      staleCursor,
      durationMs: Date.now() - started,
    };
    await stages
      .record({ ...summary })
      .catch((err: unknown) => log.warn({ err }, 'knowledge_sleep_run not recorded'));
    log.info(summary, 'Knowledge sleep finished');
    return summary;
  } finally {
    running = false;
  }
}
