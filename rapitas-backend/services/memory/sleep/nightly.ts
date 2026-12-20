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
import type { MergeDeps, SimilarMergeResult } from './similar-merge';
import { parseMergeCursor, type MergeCursor } from './similar-merge-cursor';
import type { StaleReferenceResult } from './stale-reference';
import { readSleepLimits } from './sleep-config';
import type { RunSleepTx, SleepDb } from './sleep-db';

const log = createLogger('memory:sleep');

/** The stages and their bookkeeping, injectable for tests. */
export interface SleepStages {
  readCursor(): Promise<number>;
  readMergeCursor(): Promise<MergeCursor | null>;
  recon(deadline: number): Promise<OutcomeReconResult>;
  stale(deadline: number, cursor: number): Promise<StaleReferenceResult>;
  merge(deadline: number, cursor: MergeCursor | null): Promise<SimilarMergeResult>;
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
  mergeCursor: MergeCursor | null;
  durationMs: number;
}

let running = false;

/** Replacement I/O for the production stages (tests). */
export interface SleepSources {
  db: SleepDb;
  runTx: RunSleepTx;
  mergeDeps?: MergeDeps;
}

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
 * @param sources - Replacement DB and merge side effects. / 差し替える DB と依存
 * @returns Stages. / 各段
 */
async function defaultStages(now: Date, sources?: SleepSources): Promise<SleepStages> {
  const limits = readSleepLimits();
  const [{ resolveSleepDb }, recon, stale, merge] = await Promise.all([
    import('./sleep-db'),
    import('./outcome-reconsolidation'),
    import('./stale-reference'),
    import('./similar-merge'),
  ]);
  const { db, runTx } = sources ?? (await resolveSleepDb());
  /** A field of the last run's payload; undefined when there is no readable record. */
  const lastRecorded = async (field: 'staleCursor' | 'mergeCursor'): Promise<unknown> => {
    const last = await db.timelineEvent.findFirst({
      where: { eventType: 'knowledge_sleep_run' },
      orderBy: { id: 'desc' },
      select: { payload: true },
    });
    try {
      return last ? (JSON.parse(last.payload) as Record<string, unknown>)[field] : undefined;
    } catch {
      return undefined;
    }
  };
  return {
    readCursor: async () => {
      const c = await lastRecorded('staleCursor');
      return Number.isSafeInteger(c) && (c as number) >= 0 ? (c as number) : 0;
    },
    readMergeCursor: async () => parseMergeCursor(await lastRecorded('mergeCursor')),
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
    merge: (deadline, cursor) =>
      merge.runSimilarMerge({
        db,
        runTx,
        now,
        deadline,
        maxClusters: limits.mergeMaxClusters,
        minSimilarity: limits.mergeMinSim,
        deps: sources?.mergeDeps,
        cursor,
      }),
    record: async (payload) => {
      const { appendEvent } = await import('../timeline');
      await appendEvent({ eventType: 'knowledge_sleep_run', payload }, sources?.db);
    },
  };
}

/**
 * Run one night of knowledge sleep. Returns null when a run is already in
 * progress in this process.
 *
 * @param now - Reference time. / 基準時刻
 * @param override - Replacement stages (tests). / 差し替える段
 * @param sources - Replacement I/O under the production stages. / 差し替える入出力
 * @returns Summary, or null when skipped. / 実行の要約
 */
export async function runKnowledgeSleep(
  now: Date = new Date(),
  override?: SleepStages,
  sources?: SleepSources,
): Promise<SleepRunSummary | null> {
  if (running) {
    log.warn('Knowledge sleep already running — skipped');
    return null;
  }
  running = true;
  const started = Date.now();
  try {
    const limits = readSleepLimits();
    const stages = override ?? (await defaultStages(now, sources));
    const cursor = await stages.readCursor().catch(() => 0);
    const previousMerge = await stages.readMergeCursor().catch(() => null);
    // NOTE: each deadline starts when its stage starts, so an overrun upstream
    // never shortens the next stage; the LLM-using merge runs last for that reason.
    const recon = await guarded('recon', () => stages.recon(Date.now() + limits.reconMaxMs));
    const stale = await guarded('stale', () =>
      stages.stale(Date.now() + limits.staleMaxMs, cursor),
    );
    const merge = await guarded('merge', () =>
      stages.merge(Date.now() + limits.mergeMaxMs, previousMerge),
    );
    const staleCursor = 'error' in stale ? cursor : stale.nextCursor;
    const mergeCursor = 'error' in merge ? previousMerge : merge.nextCursor;
    const summary: SleepRunSummary = {
      recon,
      stale,
      merge,
      staleCursor,
      mergeCursor,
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
