/**
 * verify-phase-clock
 *
 * Races one phase run against its limits and does what each limit requires: abandon
 * the run, give up its execution lock, or extend the lock once the verifier starts.
 * Not responsible for the timer states (verify-post-save-wait) or for settling the
 * queue item (workflow-runner-item-errors).
 */
import { createLogger } from '../../config/logger';
import { createRunScope } from './publish/publication-activity';
import { abandonTimedOutRun } from '../scheduling/auto-restart-merged-code/abandoned/abandoned-run';
import { ExecutionCancelledError } from '../agents/execution-cancelled-error';
import { getWorkflowLockTtlMs } from '../agents/execution-timeouts';
// NOTE: Namespace import — many tests mock this module partially, and a named import
// of a missing export would stop the whole test file from loading.
import * as lock from '../agents/task-execution-lock';
import { runWithPhaseClock, type PhaseClockSignals } from './phase-clock-signal';
import { WorkflowStageTimeoutError } from './workflow-stage-limit';
import { breakPreparationStreak } from './preparation-timeout-halt';
import { POST_PHASE_GRACE_MS } from './queue-stall-policy';
import {
  armPhaseBackstop,
  createPostSaveRelease,
  type PhaseBackstop,
  type PostSaveRaceOptions,
} from './verify-post-save-wait';
import type { WorkflowAdvanceResult } from './workflow-types';

const log = createLogger('workflow-runner');

/** Slack kept on the lock beyond the phase limit and the post-save limit. */
const LOCK_SLACK_MS = 5 * 60_000;

/**
 * Race a phase's advanceWorkflow call against its limits. A limit only stops the
 * wait, so the run it leaves behind is marked abandoned.
 *
 * An `in_progress` run has two clocks: the preparation before the verifier starts,
 * then the phase limit counted from that start (task 1860). Once it saved verify.md,
 * what is left is system-side waiting (task 1803): reaching the post-save limit ends
 * only the wait — the run is neither abandoned nor reported as timed out.
 *
 * @param orchestrator - Orchestrator exposing advanceWorkflow. / ワークフロー進行を持つオーケストレータ
 * @param taskId - Task whose phase is advancing. / 進行対象タスクID
 * @param phaseTimeoutMs - Phase limit in milliseconds. / 段階の上限(ミリ秒)
 * @param options - Phase being run, post-save limit and timers. / 段階・保存後の上限・タイマー
 * @returns The phase result or a post-save release. / フェーズ結果
 * @throws {WorkflowStageTimeoutError} When the preparation limit is reached. / 準備の上限超過
 * @throws {Error} When the phase limit is reached. / 段階の時間切れ
 */
export async function raceWorkflowAdvance(
  orchestrator: { advanceWorkflow(taskId: number): Promise<WorkflowAdvanceResult> },
  taskId: number,
  phaseTimeoutMs: number,
  options: PostSaveRaceOptions = {},
): Promise<WorkflowAdvanceResult> {
  // NOTE: Breadcrumb for the silent first-advance hang after a restart
  // (2026-08-30: 16 min with zero log lines). If this line is the last one
  // before silence, the hang is inside advanceWorkflow — between this log and
  // the next stage log (preflight done → overlap guard → prepare → probe).
  log.info({ taskId, phaseTimeoutMs }, '[WorkflowRunner] Advancing workflow (race armed)');
  const scope = createRunScope(taskId);
  let owner: symbol | undefined;
  let clock: PhaseBackstop | undefined;
  const abandon = () => {
    try {
      abandonTimedOutRun(taskId, scope);
    } catch (err) {
      log.warn({ err, taskId }, '[WorkflowRunner] Failed to mark the timed-out run abandoned');
    }
  };
  // Armed before the run starts, so a save made at once is not missed.
  const backstop = new Promise<WorkflowAdvanceResult>((resolve, reject) => {
    clock = armPhaseBackstop(taskId, phaseTimeoutMs, options, {
      onTimeout: () => {
        abandon();
        const mins = Math.round(phaseTimeoutMs / 60000);
        reject(new Error(`Phase execution timeout for task ${taskId} (${mins} minutes)`));
      },
      onPreparationTimeout: (limitMs) => {
        abandon();
        // Only the lease this run took; the run's next ownership check then fails.
        if (owner) lock.releaseTaskExecutionLock(taskId, owner);
        reject(new WorkflowStageTimeoutError(taskId, 'preparation', limitMs, limitMs));
      },
      onPostSaveLimit: () => resolve(createPostSaveRelease(taskId, executionPromise)),
    });
  });
  const signals: PhaseClockSignals = {
    lockAcquired: (lockedTaskId, acquired) => {
      if (lockedTaskId === taskId) owner = acquired;
    },
    agentStarting: (startingTaskId) => {
      if (startingTaskId !== taskId) return;
      const state = clock?.agentStarting();
      if (state === 'refused') {
        throw new ExecutionCancelledError(
          'Preparation limit reached: this run may no longer start an agent',
        );
      }
      if (state !== 'started') return;
      if (owner) {
        const needed =
          phaseTimeoutMs + (options.postSaveCapMs ?? POST_PHASE_GRACE_MS) + LOCK_SLACK_MS;
        const ttlMs = Math.max(getWorkflowLockTtlMs(), needed);
        if (!lock.extendTaskExecutionLock(taskId, owner, ttlMs)) {
          log.warn({ taskId }, '[WorkflowRunner] Execution lock could not be extended');
        }
      }
      void breakPreparationStreak(taskId);
    },
  };
  const executionPromise = runWithPhaseClock(signals, () =>
    scope.run(() => orchestrator.advanceWorkflow(taskId)),
  );
  // A run that settled in time must not be marked later by a timer left armed.
  return Promise.race([executionPromise, backstop]).finally(() => clock?.dispose());
}
