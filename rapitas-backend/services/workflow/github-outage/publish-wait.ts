/**
 * github-outage/publish-wait
 *
 * Decides whether a failed push / PR creation waits for GitHub instead of failing (task 1732),
 * records that, and tells each publication entry point how to read its result. During an outage
 * or a suspicion a failure becomes a wait; with an unreadable status page and no episode it stays
 * a failure, as before. Not responsible for the record's shape (publish-wait-records.ts) or for
 * publishing again (publish-resume.ts).
 *
 * NOTE: The stop guard and the hold are imported lazily: this module is loaded by every
 * publication entry point, whose tests mock only what those entry points use.
 */
import { createLogger } from '../../../config/logger';
import { logCycleEvent } from '../../observability';
import { PR_CREATION_IN_FLIGHT_ERROR } from '../pr-in-flight-wait';
import type { TransitionActor } from '../transition-recorder';
import type { AutoCommitPRResult, PublishOptions } from '../publish/workflow-auto-commit-types';
import {
  closePublishWait,
  isPublishWaitOpen,
  recordPublishWait,
  type PublishWaitDb,
} from './publish-wait-records';
import { isOutageAtFailure } from './publish-outage-judge';

const log = createLogger('workflow:publish-wait');

/** Matches the PR-creation lock's staleness window (pr-duplicate-guard). */
const LOCK_STALE_MS = 5 * 60_000;
const LOCK_POLL_MS = 1_000;

/** How an entry point must read a publication result. */
export type PublicationState = 'waiting' | 'unpublished' | 'normal';

type Find = (args: unknown) => Promise<unknown>;

async function readTask<T>(db: unknown, taskId: number, select: object): Promise<T | null> {
  const model = (db as PublishWaitDb).task;
  const find = model?.findUnique as unknown as Find | undefined;
  if (!find) return null;
  return (await find.call(model, { where: { id: taskId }, select })) as T | null;
}

/**
 * Settle the outage side of a PR stage. Must run before the PR-creation lock is released, so the
 * lock's loser always reads the record. Never throws.
 *
 * @param p.db - Prisma client / Prismaクライアント
 * @param p.result - Stage result; `outageWait` is written onto it / 段の結果
 * @param p.request - Set only by callers that can resume / 再開できる呼び出し元の指定
 */
export async function settlePrStagePublication(p: {
  db: unknown;
  taskId: number;
  result: AutoCommitPRResult;
  gitCwd: string;
  repositoryUrl?: string | null;
  request: PublishOptions['outageWait'];
  isNoChangeCompletion: (i: { errorBlob: string; filesChanged: number | undefined }) => boolean;
}): Promise<void> {
  const { db, taskId, result, request } = p;
  try {
    const pr = result.autoPRResult;
    if (!pr || !result.autoCommitResult?.success || pr.error === PR_CREATION_IN_FLIGHT_ERROR)
      return;
    const files = result.autoCommitResult.filesChanged;
    const noDiff =
      !pr.success &&
      p.isNoChangeCompletion({
        errorBlob: pr.error ?? '',
        // 0 also means "already committed", so only a real change may veto the text match.
        filesChanged: files && files > 0 ? files : undefined,
      });
    if (pr.success || noDiff) {
      await closePublishWait(db, taskId, pr.success ? 'published' : 'no_diff');
      return;
    }
    if (!request) return;
    const { publicationAborted } = await import('../publication-cancellation-guard');
    if (await publicationAborted(taskId, 'outage_wait')) return;

    const hadOpen = await isPublishWaitOpen(db, taskId).catch(() => true);
    try {
      const task = await readTask<{ workflowStatus: string | null }>(db, taskId, {
        workflowStatus: true,
      });
      let override = request.override;
      if (override) {
        const { committedTreeIdentity } =
          await import('../publish/workflow-auto-commit-tree-identity');
        override = { ...override, committedTreeIdentity: await committedTreeIdentity(p.gitCwd) };
      }
      // Written BEFORE judging: reading the status page takes seconds, and the watcher must not
      // merge the old head meanwhile.
      await recordPublishWait(db, taskId, {
        stage: 'verify',
        workflowStatus: task?.workflowStatus ?? null,
        source: request.source,
        error: pr.error?.slice(0, 500),
        ...(override ? { override } : {}),
      });
    } catch (err) {
      log.error({ err, taskId }, '[publish-wait] Could not record the wait — failing instead');
      result.outageWait = 'record_failed';
      return;
    }

    let outage: boolean;
    try {
      outage = await isOutageAtFailure(taskId, { repositoryUrl: p.repositoryUrl, cwd: p.gitCwd });
    } catch (err) {
      log.warn({ err, taskId }, '[publish-wait] Outage judgement failed — keeping the wait');
      outage = true;
    }
    if (outage) {
      result.outageWait = 'waiting';
      logCycleEvent('github.outage_task_held', {
        task: taskId,
        cause: 'publish_outage_wait',
        source: request.source,
      });
      log.warn(
        { taskId, error: pr.error },
        '[publish-wait] Publication failed during a GitHub outage',
      );
    } else if (!hadOpen) {
      // An earlier open wait stays: its commit is still unpublished.
      await closePublishWait(db, taskId, 'not_outage');
    }
  } catch (err) {
    log.error({ err, taskId }, '[publish-wait] Settling the publication failed');
  }
}

/** Wait until the PR-creation lock's winner is done, so its record is visible. */
async function waitForPrLockRelease(db: unknown, taskId: number): Promise<void> {
  const deadline = Date.now() + LOCK_STALE_MS;
  for (;;) {
    const row = await readTask<{ prCreationLockedAt?: Date | null }>(db, taskId, {
      prCreationLockedAt: true,
    });
    const lockedAt = row?.prCreationLockedAt?.getTime();
    if (!lockedAt || Date.now() - lockedAt > LOCK_STALE_MS || Date.now() > deadline) return;
    await new Promise((r) => setTimeout(r, LOCK_POLL_MS));
  }
}

/**
 * How to read a publication result. `waiting`: hold; no block, completion or retry count.
 * `unpublished`: a linked PR is no proof of success — fail as "PR not created".
 *
 * @param db - Prisma client / Prismaクライアント
 * @param taskId - Task id / タスクID
 * @param result - performAutoCommitAndPR result / 公開処理の結果
 * @returns The state; `unpublished` when the record cannot be read / 読み方
 */
export async function publicationStateAfter(
  db: unknown,
  taskId: number,
  result: AutoCommitPRResult,
): Promise<PublicationState> {
  if (result.outageWait === 'waiting') return 'waiting';
  if (result.outageWait === 'record_failed') return 'unpublished';
  if (result.requested && !result.requested.autoCreatePR) return 'normal';
  if (result.autoPRResult?.success === true) return 'normal';
  const lostLock = result.autoPRResult?.error === PR_CREATION_IN_FLIGHT_ERROR;
  try {
    if (lostLock) await waitForPrLockRelease(db, taskId);
    if (!(await isPublishWaitOpen(db, taskId))) return 'normal';
    return lostLock ? 'waiting' : 'unpublished';
  } catch (err) {
    log.warn({ err, taskId }, '[publish-wait] Wait record unreadable — treating as unpublished');
    return 'unpublished';
  }
}

/**
 * Park a verified task whose publication waits, in the ordinary merge-wait shape.
 *
 * @param p.fromStatusIn - Widen only after checking the task may be revived / 復帰確認後のみ
 * @returns True when parked / 保留できたら true
 */
export async function holdPublishWait(p: {
  taskId: number;
  source: string;
  actor?: TransitionActor;
  sessionId?: number;
  fromStatusIn?: string[];
}): Promise<boolean> {
  const { holdForRequiredMerge } = await import('../required-merge-hold');
  return holdForRequiredMerge({
    ...p,
    fromStatus: 'verify_done',
    metadata: { waitReason: 'github_outage', publishWait: true },
  });
}

/** The CI-repair failures that come from talking to GitHub. */
function isRemoteFailure(r: { outcome: string; reason?: string }): boolean {
  return (
    r.outcome === 'push_failed' ||
    r.outcome === 'push_rejected' ||
    (r.outcome === 'git_unreadable' && r.reason === 'fetch / rev-parse')
  );
}

/**
 * Keep a CI-repair round waiting when its push failed during an outage: record the wait and hand
 * the queue item back, so no verifier judges the old head.
 *
 * @param db - Prisma client / Prismaクライアント
 * @param taskId - Task id / タスクID
 * @param result - Failed publication result / 失敗した結果
 * @param releaseItem - Hands the running queue item back / キュー項目の手放し
 * @returns True when the round waits (the caller must not block) / 待ちにしたら true
 */
export async function holdCiRepairForOutage(
  db: unknown,
  taskId: number,
  result: { outcome: string; reason?: string },
  releaseItem: (taskId: number) => Promise<void>,
): Promise<boolean> {
  if (!isRemoteFailure(result)) return false;
  try {
    const task = await readTask<{
      workflowStatus: string | null;
      workingDirectory?: string | null;
      theme?: { repositoryUrl?: string | null; workingDirectory?: string | null } | null;
    }>(db, taskId, {
      workflowStatus: true,
      workingDirectory: true,
      theme: { select: { repositoryUrl: true, workingDirectory: true } },
    });
    if (!task) return false;
    const hadOpen = await isPublishWaitOpen(db, taskId);
    await recordPublishWait(db, taskId, {
      stage: 'ci_repair',
      workflowStatus: task.workflowStatus,
      source: 'ci_repair_publish',
      error: `${result.outcome}: ${result.reason ?? ''}`.slice(0, 500),
    });
    const outage = await isOutageAtFailure(taskId, {
      repositoryUrl: task.theme?.repositoryUrl,
      cwd: task.workingDirectory ?? task.theme?.workingDirectory,
    });
    if (!outage) {
      if (!hadOpen) await closePublishWait(db, taskId, 'not_outage');
      return false;
    }
  } catch (err) {
    log.warn({ err, taskId }, '[publish-wait] CI-repair wait failed — blocking as before');
    return false;
  }
  // The parked record already refuses a start; a failed hand-back must not turn into a block.
  await releaseItem(taskId).catch((err: unknown) => {
    log.warn({ err, taskId }, '[publish-wait] Could not hand back the queue item');
  });
  logCycleEvent('github.outage_task_held', {
    task: taskId,
    cause: 'publish_outage_wait',
    source: 'ci_repair_publish',
  });
  return true;
}
