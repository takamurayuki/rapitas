/**
 * execution/execute/execute-parallel-recheck
 *
 * The implementer re-check of task 1572 for POST /tasks/:id/execute (task
 * 1594): decides whether this manual run may change files, runs the gate
 * without requiring a theme slot, builds the refusal and registers the accepted
 * run. Runs before a session exists. Not responsible for the gate's rules.
 */
import { prisma } from '../../../../../config/database';
import { createLogger } from '../../../../../config/logger';
import type { TaskForExecution } from '../../../../../services/task/task-resolver';
import {
  guardParallelRecheck,
  type HoldInput,
} from '../../../../../services/workflow/auto-run/parallel/recheck';
import {
  clearRecheckHold,
  readRecheckMark,
} from '../../../../../services/workflow/auto-run/parallel/recheck/recheck-state';
import {
  narrowWorkflowMode,
  narrowWorkflowStatus,
} from '../../../../../services/workflow/workflow-types.guards.generated';
import type { ExecuteRequestBody, ExecuteStop } from './execute-preconditions';
import {
  listRunningTaskIds,
  registerManualRun,
  serializeManualAdmission,
} from './manual-run-registry';

const log = createLogger('routes:agent-execution:execute');

/** Files named in the error message; the response carries all of them. */
const MESSAGE_FILE_LIMIT = 5;

/** What the admission needs to know about the manual run. */
export interface ManualRunRequest {
  task: TaskForExecution;
  taskIdNum: number;
  body: ExecuteRequestBody;
  workflowDisabled: boolean;
  workDir: string;
  /** Execution lock owner of this request. / この実行のロックの持ち主 */
  owner: symbol;
}

/**
 * Whether the run only researches or plans. Writes nothing: resolving the
 * agent here would advance workflowStatus before executeSetup overwrites it.
 */
async function isReadOnlyRun(p: ManualRunRequest): Promise<boolean> {
  const { task, taskIdNum, body } = p;
  if (body.mode === 'research') return true;
  if (p.workflowDisabled || body.instruction || body.sessionId) return false;
  const plan = await prisma.workflowFile.findFirst({
    where: { taskId: taskIdNum, fileType: 'plan' },
    select: { id: true },
  });
  if (plan) return false;
  const { getModeSettings, buildRoleByStatus } =
    await import('../../../../../services/workflow/workflow-mode-config');
  const { predictStatusFromExistingArtifacts } =
    await import('../../../../../services/workflow/artifact-reuse-reconciler');
  const settings = await getModeSettings(narrowWorkflowMode(task.workflowMode));
  const status = await predictStatusFromExistingArtifacts(
    taskIdNum,
    narrowWorkflowStatus(task.workflowStatus),
    settings.includePlan,
    true,
  );
  const role = buildRoleByStatus(settings)[status];
  return role === 'researcher' || role === 'planner';
}

/** An unconsumed mark on a run that may change files. */
async function needsRecheck(p: ManualRunRequest): Promise<boolean> {
  try {
    if (!(await readRecheckMark(prisma, p.taskIdNum)).pending) return false;
  } catch (err) {
    // The gate reads the mark again and holds with mark_read_failed.
    log.warn({ err, taskId: p.taskIdNum }, '[API] re-check mark read failed');
  }
  return !(await isReadOnlyRun(p).catch((err) => {
    log.warn({ err, taskId: p.taskIdNum }, '[API] could not classify the run — re-checking');
    return false;
  }));
}

function refusal(hold: HoldInput): ExecuteStop {
  const files = hold.files.slice(0, MESSAGE_FILE_LIMIT).join(', ');
  const rest = hold.files.length - MESSAGE_FILE_LIMIT;
  const cause =
    hold.files.length > 0
      ? `重なったファイル: ${files}${rest > 0 ? ` ほか ${rest} 件` : ''}`
      : `詳細: ${hold.detail}`;
  const head =
    hold.opponentTaskId != null
      ? `実行中のタスク #${hold.opponentTaskId} と重なるため、実行を開始できません`
      : '実行中のタスクとの重なりを確かめられないため、実行を開始できません';
  return {
    status: 409,
    body: {
      success: false,
      code: 'PARALLEL_RECHECK_HOLD',
      error: `${head}（理由: ${hold.reason}）。${cause}`,
      opponentTaskId: hold.opponentTaskId,
      reason: hold.reason,
      detail: hold.detail,
      files: hold.files,
    },
  };
}

/**
 * Admit a manual run: re-check a marked run that may change files, and
 * register the accepted run as running on its repository.
 *
 * @param p - The manual run / 手での実行
 * @returns The mark consumer to call right before the launch (when one is due),
 *          or the response to stop with / 起動直前に呼ぶ消化処理、または停止応答
 */
export async function admitManualExecution(
  p: ManualRunRequest,
): Promise<{ ok: true; consume?: () => Promise<void> } | { stop: ExecuteStop }> {
  const { task, taskIdNum, workDir } = p;
  const recheck = await needsRecheck(p);
  return serializeManualAdmission(async () => {
    let consume: (() => Promise<void>) | undefined;
    if (recheck) {
      const outcome = await guardParallelRecheck(
        taskIdNum,
        { role: 'implementer', outputFile: null, nextStatus: 'in_progress' },
        { themeId: task.themeId, theme: { workingDirectory: workDir } },
        narrowWorkflowStatus(task.workflowStatus),
        task.workflowMode,
        { getPrisma: async () => prisma },
        {
          requireEnrollment: false,
          loadRunningTaskIds: () => listRunningTaskIds(prisma, workDir, taskIdNum),
          deferConsume: true,
        },
      );
      if (outcome.done) {
        // A refused manual run is not waiting: it must not exempt the task from stall checks.
        clearRecheckHold(taskIdNum);
        const hold = outcome.hold ?? {
          opponentTaskId: null,
          reason: 'held',
          detail: outcome.result.held ?? '',
          files: [],
          exempt: false,
        };
        return { stop: refusal(hold) };
      }
      consume = outcome.consume;
    }
    registerManualRun(taskIdNum, p.owner, workDir);
    return { ok: true as const, consume };
  });
}
