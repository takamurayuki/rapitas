/**
 * OrganizeRun
 *
 * One run of the automatic folder organizer for the request's workspace
 * (nav78 §3.4 手動, §3.5): open the run record, read the snapshot, plan,
 * write, remove the folders this run created that stayed empty, and finish
 * the record with the result the manual route returns.
 *
 * Result values (§3.5 結果の値):
 * - failed — the plan could not be made (all counts 0), or the writes were
 *   aborted after consecutive failures (counts so far + `aborted`), or the
 *   writes stopped on an unexpected exception (likewise). Always with an
 *   errorSummary, which the manual result returns too: only a stop after
 *   consecutive failures starts with ABORTED_SUMMARY, so the screens can tell
 *   the two stops apart. Once the plan exists, the settlement of the new folders and
 *   the record's finish always run.
 * - partial — ran to the end with any skip, failure or carry-over.
 * - succeeded — ran to the end with none.
 *
 * `organizeNotesNow` takes the shared in-process guard first, so a second
 * manual request in the same workspace is refused with organize_running.
 *
 * Not responsible for the scheduled trigger — see organize-scheduled.
 */
import type { PrismaInstance } from '../note-record';
import { requestWorkspaceId } from '../note-scope';
import { createLogger } from '../../../config/logger';
import { invalidateNoteLexicalIndex } from '../memory/note-lexical-index';
import type { OrganizeRunStatus, OrganizeTrigger } from './organize-config';
import { withOrganizeGuard } from './organize-guard';
import { generateFolderName, type FolderNamer } from './organize-naming';
import { buildOrganizePlan } from './organize-plan';
import { OrganizeExecutor, type MovedNote } from './organize-executor';
import {
  createRunRecord,
  deferredTotal,
  finishRunRecord,
  type DeferredReasons,
} from './organize-record';
import { loadOrganizeSnapshot, settleCreatedFolder } from './store';

const logger = createLogger('notes:organize');

/** Knobs a caller (or a test) may set. */
export interface OrganizeOptions {
  trigger?: OrganizeTrigger;
  /** The run's clock (tests move it to check the 7-day hold). */
  now?: () => Date;
  /** The folder namer (tests replace the model with a fixed name). */
  nameFolder?: FolderNamer;
}

/** What a manual run answers (§3.5 結果の返し方). */
export interface OrganizeResult {
  runId: number;
  status: Exclude<OrganizeRunStatus, 'running'>;
  moved: MovedNote[];
  createdFolders: { id: number; name: string }[];
  skippedCount: number;
  failedCount: number;
  deferredCount: number;
  deferredReasons: DeferredReasons;
  /**
   * The run record's errorSummary (error kinds and counts, never note text).
   * A `failed` run stopped after consecutive write failures has
   * ABORTED_SUMMARY as its first part; any other `failed` run does not.
   */
  errorSummary: string | null;
}

/**
 * The errorSummary part of a run stopped after consecutive write failures
 * (§3.5 連続失敗による打ち切り).
 *
 * NOTE: the screens match this exact token to word the stop as "writes kept
 * failing" (review stage2 re-review C1); renaming it changes the API contract.
 */
const ABORTED_SUMMARY = 'aborted_after_consecutive_failures';

/** The plan could not be made; the run is recorded as failed. */
export class OrganizePlanError extends Error {
  constructor(
    readonly runId: number,
    readonly reason: unknown,
  ) {
    super(`folder organize run ${runId} could not plan`);
    this.name = 'OrganizePlanError';
  }
}

function summarize(kinds: Map<string, number>, aborted: boolean): string | null {
  const parts = [...kinds.entries()].map(([k, n]) => `${k}=${n}`);
  if (aborted) parts.unshift(ABORTED_SUMMARY);
  return parts.length > 0 ? parts.join('; ') : null;
}

/**
 * Run the organizer once for the request's workspace. The caller holds the
 * workspace's guard (see organizeNotesNow).
 *
 * @param db - Client / クライアント
 * @param options - Trigger, clock and namer / 契機・時計・命名
 * @returns The run's result / 実行結果
 * @throws {OrganizePlanError} when the snapshot, validation or classification failed / 計画を作れなかったとき
 */
export async function runNoteOrganize(
  db: PrismaInstance,
  options: OrganizeOptions = {},
): Promise<OrganizeResult> {
  const clock = options.now ?? (() => new Date());
  const nameFolder = options.nameFolder ?? generateFolderName;
  const workspaceId = requestWorkspaceId();
  const startedAt = clock();
  const runId = await createRunRecord(db, workspaceId, options.trigger ?? 'manual', startedAt);

  let executor: OrganizeExecutor;
  try {
    const snapshot = await loadOrganizeSnapshot(db, workspaceId);
    const plan = await buildOrganizePlan(db, snapshot, startedAt);
    executor = new OrganizeExecutor(
      db,
      workspaceId,
      plan,
      runId,
      startedAt,
      nameFolder,
      snapshot.folders,
    );
  } catch (error) {
    const kind = error instanceof Error ? error.name || 'Error' : 'unknown';
    logger.warn({ err: error, runId, workspaceId }, 'folder organize run could not plan');
    await finishRunRecord(
      db,
      runId,
      {
        status: 'failed',
        movedCount: 0,
        createdFolders: 0,
        skippedCount: 0,
        failedCount: 0,
        deferredReasons: {},
        errorSummary: `plan_failed=${kind}`,
      },
      clock(),
    );
    throw new OrganizePlanError(runId, error);
  }

  try {
    await executor.run();
  } catch (error) {
    // NOTE: the moves so far stay; the clean-up and the record below must
    // still run so the row never stays `running` (review stage2-A must-fix 5).
    logger.warn({ err: error, runId, workspaceId }, 'folder organize writes stopped');
    executor.abortRest(error);
  }
  const createdFolders: { id: number; name: string }[] = [];
  for (const folder of executor.createdFolders) {
    let removed = false;
    try {
      const settled = await settleCreatedFolder(db, workspaceId, folder.id);
      removed = settled.removed;
      if (removed) executor.revertMoves(settled.reverted);
    } catch (error) {
      // A leftover folder is harmless: next run re-evaluates against it.
      executor.errorKinds.set('new_folder_settle_failed', 1);
      logger.warn({ err: error, runId, folderId: folder.id }, 'new folder not settled');
    }
    if (!removed) createdFolders.push(folder);
  }

  const deferredReasons: DeferredReasons = {};
  for (const reason of executor.deferred.values()) {
    deferredReasons[reason] = (deferredReasons[reason] ?? 0) + 1;
  }
  const leftovers = executor.skippedCount + executor.failedCount + deferredTotal(deferredReasons);
  const stopped = executor.aborted || executor.crashed;
  const status = stopped ? 'failed' : leftovers > 0 ? 'partial' : 'succeeded';
  const outcome = {
    status,
    movedCount: executor.moved.length,
    createdFolders: createdFolders.length,
    skippedCount: executor.skippedCount,
    failedCount: executor.failedCount,
    deferredReasons,
    errorSummary: summarize(executor.errorKinds, executor.aborted),
  } as const;
  try {
    await finishRunRecord(db, runId, outcome, clock());
  } catch (error) {
    // The moves are written; a record left `running` reads as failed after an hour.
    logger.warn({ err: error, runId }, 'folder organize run record not finished');
  }
  // Organizer moves change where notes sit; ラピ's note index is dropped (§2.3).
  if (executor.moved.length > 0) invalidateNoteLexicalIndex(workspaceId);
  logger.info(
    { runId, workspaceId, status, moved: outcome.movedCount, created: outcome.createdFolders },
    'folder organize run finished',
  );
  return {
    runId,
    status,
    moved: executor.moved,
    createdFolders,
    skippedCount: executor.skippedCount,
    failedCount: executor.failedCount,
    deferredCount: deferredTotal(deferredReasons),
    deferredReasons,
    errorSummary: outcome.errorSummary,
  };
}

/**
 * Run the organizer now for the request's workspace (the manual trigger),
 * refusing while another run of that workspace is in progress.
 *
 * @param db - Client / クライアント
 * @param options - Clock and namer / 時計・命名
 * @returns The run's result / 実行結果
 * @throws {OrganizeRunningError} when a run is in progress / 実行中のとき
 * @throws {OrganizePlanError} when the plan could not be made / 計画を作れなかったとき
 */
export async function organizeNotesNow(
  db: PrismaInstance,
  options: Omit<OrganizeOptions, 'trigger'> = {},
): Promise<OrganizeResult> {
  return withOrganizeGuard(requestWorkspaceId(), () =>
    runNoteOrganize(db, { ...options, trigger: 'manual' }),
  );
}
