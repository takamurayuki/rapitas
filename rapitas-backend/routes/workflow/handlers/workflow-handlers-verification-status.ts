/**
 * Workflow Handlers — Self-Verification Status
 *
 * GET /workflow/tasks/:taskId/run-verification/:runId and
 * GET /workflow/tasks/:taskId/run-verification/latest — read-only lookups
 * over the TimelineEvent rows a verification job wrote (see
 * verification-job-store.ts). Never starts a new verification job; a GET
 * against a runId or task with no matching start event returns 404 rather
 * than falling back to launching one.
 *
 * Both accept `?waitSeconds=N` (see verification-status-wait.ts): the answer is
 * held until the job ends or N seconds pass, so an agent waiting for a result
 * spends one turn per wait instead of one per poll.
 */
import { createLogger } from '../../../config/logger';
import {
  getJobByRunId,
  getLatestJob,
  type VerificationJobRecord,
} from '../../../services/workflow/verification-job-store';
import { isValidEntityId } from '../../../utils/common/id-validation';
import { changedFileCountNote } from '../../../services/workflow/verification-refusal';
import {
  resolveClaimTemplate,
  type ClaimTemplateFields,
} from '../../../services/workflow/verify-claim-template';

import {
  parseWaitSeconds,
  realWaitClock,
  waitForJobEnd,
  type WaitClock,
} from './verification-status-wait';

const log = createLogger('routes:workflow:self-verification-status');

/** Minimal Elysia context shape these handlers need. */
interface RunVerificationStatusContext {
  params: { taskId: string; runId: string };
  query?: { waitSeconds?: unknown };
  set: { status?: number | string };
}

interface RunVerificationLatestContext {
  params: { taskId: string };
  query?: { waitSeconds?: unknown };
  set: { status?: number | string };
}

/** Shape a derived job record into the status-specific response fields. */
function toResponse(record: VerificationJobRecord, template: ClaimTemplateFields) {
  switch (record.status) {
    case 'running':
      return {
        success: true,
        runId: record.runId,
        operation: record.operation,
        worktreePath: record.worktreePath,
        revision: record.revision,
        commands: record.commands,
        status: 'running',
        startedAt: record.startedAt,
      };
    case 'completed':
      return {
        success: true,
        runId: record.runId,
        operation: record.operation,
        worktreePath: record.worktreePath,
        revision: record.revision,
        commands: record.commands,
        status: 'completed',
        ok: record.ok,
        unverifiable: record.unverifiable,
        checks: record.checks,
        summary: record.summary,
        markdown: record.markdown,
        finishedAt: record.finishedAt,
        durationMs: record.durationMs,
        // Task 1583: advisory findings and the scenario rows the implementer
        // answers via POST /self-check; never part of `ok`.
        selfReview: record.selfReview,
        // Task 1583 F6: why the run is unconfirmed and the gate's own verdict.
        unverifiableReason: record.unverifiableReason,
        machineChecksOk: record.machineChecksOk,
        failedCheckNames: record.failedCheckNames,
        checkTiming: record.checkTiming,
        // Task 1794: paste-ready claim, or null with `claimTemplateReason`.
        ...template,
      };
    case 'failed':
      return {
        success: true,
        runId: record.runId,
        operation: record.operation,
        worktreePath: record.worktreePath,
        revision: record.revision,
        commands: record.commands,
        status: 'failed',
        error: record.error,
        changedFileCount: record.changedFileCount,
        finishedAt: record.finishedAt,
        checkTiming: record.checkTiming,
      };
    case 'interrupted':
      return {
        success: true,
        runId: record.runId,
        operation: record.operation,
        worktreePath: record.worktreePath,
        revision: record.revision,
        commands: record.commands,
        status: 'interrupted',
        startedAt: record.startedAt,
        changedFileCount: record.changedFileCount,
        note: [
          'サーバープロセス再起動または長時間無応答のため中断と判定されました',
          changedFileCountNote(record.changedFileCount),
        ]
          .filter(Boolean)
          .join('。'),
      };
    default:
      // Exhaustive switch above covers every VerificationJobRecord['status'];
      // this branch only guards a future status value added without updating
      // this function.
      return {
        success: true,
        runId: record.runId,
        operation: record.operation,
        worktreePath: record.worktreePath,
        revision: record.revision,
        commands: record.commands,
        status: record.status,
      };
  }
}

/**
 * The response for a job, with the claim template a completed one carries.
 * Holds a running job for `waitSeconds` first. The wait follows the job's own
 * runId, so `latest` keeps the run it started with.
 */
async function respond(
  taskId: number,
  initial: VerificationJobRecord,
  query: { waitSeconds?: unknown } | undefined,
  clock: WaitClock,
) {
  const record = await waitForJobEnd(
    initial,
    parseWaitSeconds(query?.waitSeconds),
    () => getJobByRunId(taskId, initial.runId),
    clock,
  );
  return toResponse(record, await resolveClaimTemplate(taskId, record, getJobByRunId));
}

/**
 * Return one verification job's current state. Delegates to the `latest`
 * handler when `:runId` is literally `latest`, so route-registration order
 * cannot cause `latest` to be misread as a runId.
 *
 * @param ctx - Elysia handler context with `taskId`/`runId`/optional `query.waitSeconds`. / Elysiaハンドラコンテキスト
 * @param clock - Time sources (tests inject a fake) / 時間の取得元
 * @returns The job's state, or 404 when the runId is unknown. / ジョブ状態または404
 */
export async function handleRunVerificationStatus(
  ctx: RunVerificationStatusContext,
  clock: WaitClock = realWaitClock,
) {
  if (!isValidEntityId(ctx.params.taskId)) {
    ctx.set.status = 400;
    return { success: false, error: 'invalid taskId' };
  }
  const taskId = Number(ctx.params.taskId);
  if (ctx.params.runId === 'latest') {
    return handleRunVerificationLatest(ctx as RunVerificationLatestContext, clock);
  }

  try {
    const record = await getJobByRunId(taskId, ctx.params.runId);
    if (!record) {
      ctx.set.status = 404;
      return { success: false, error: '指定された runId の検証ジョブが見つかりません' };
    }
    return await respond(taskId, record, ctx.query, clock);
  } catch (err) {
    log.warn({ err, taskId, runId: ctx.params.runId }, '[self-verification-status] lookup failed');
    ctx.set.status = 500;
    return {
      success: false,
      error: `検証ジョブ状態の取得に失敗しました: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/**
 * Return the most recently started verification job for a task. Never
 * starts a new job.
 *
 * @param ctx - Elysia handler context with `taskId`/optional `query.waitSeconds`. / Elysiaハンドラコンテキスト
 * @param clock - Time sources (tests inject a fake) / 時間の取得元
 * @returns The latest job's state, or 404 when no job exists for this task. / 最新ジョブ状態または404
 */
export async function handleRunVerificationLatest(
  ctx: RunVerificationLatestContext,
  clock: WaitClock = realWaitClock,
) {
  if (!isValidEntityId(ctx.params.taskId)) {
    ctx.set.status = 400;
    return { success: false, error: 'invalid taskId' };
  }
  const taskId = Number(ctx.params.taskId);

  try {
    const record = await getLatestJob(taskId);
    if (!record) {
      ctx.set.status = 404;
      return { success: false, error: 'このタスクの検証ジョブは存在しません' };
    }
    return await respond(taskId, record, ctx.query, clock);
  } catch (err) {
    log.warn({ err, taskId }, '[self-verification-status] latest lookup failed');
    ctx.set.status = 500;
    return {
      success: false,
      error: `検証ジョブ状態の取得に失敗しました: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
