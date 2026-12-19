/**
 * Workflow Orchestrator — Preflight intake stage
 *
 * The stops that come just before the first research: the intake quality gate,
 * the visual criterion of a project with visual rules (task 2064), and then the
 * visual-direction question of a screen project (task 2061). Split
 * out of the preflight (file-size limit). Not responsible for the other
 * preflight guards or for mode selection.
 */
import { prisma } from '../../config';
import { createLogger } from '../../config/logger';
import type { WorkflowAdvanceResult } from './workflow-agent-executor';
import type { WorkflowRole, WorkflowStatus } from './workflow-types';
import type { ResolvedTask } from './workflow-orchestrator-preflight';

const log = createLogger('workflow-orchestrator');

async function visualDirectionStop(
  task: ResolvedTask,
  role: WorkflowRole,
): Promise<WorkflowAdvanceResult | null> {
  const { SCREEN_TASK_PREFIX } = await import('../organization/screen-task-payload');
  if (!task.title?.startsWith(SCREEN_TASK_PREFIX)) return null;
  const { runVisualDirectionGate } = await import('./visual-direction/visual-direction-gate');
  const gate = await runVisualDirectionGate(task);
  const draft = 'draft' as WorkflowStatus;
  if (gate.kind === 'proceed') return null;
  if (gate.kind === 'asked') {
    return {
      success: true,
      role,
      status: 'awaiting_question',
      output: '見た目の方向の質問を作成しました（回答後に再開します）',
    };
  }
  if (gate.kind === 'unreadable') {
    const error = '見た目の方向の判定ができないため、次の回でやり直します';
    return { success: false, skipped: true, role, status: draft, error };
  }
  return {
    success: false,
    skipped: true,
    role,
    status: draft,
    held: `タスク #${gate.peerTaskId} の見た目の方向の回答待ち`,
    holdKind: 'visual_direction',
    holdPeerTaskIds: [gate.peerTaskId],
  };
}

// NOTE: Held rather than skipped over: research started without it would never get the criterion.
async function visualRulesStop(
  taskId: number,
  role: WorkflowRole,
): Promise<WorkflowAdvanceResult | null> {
  try {
    const { ensureVisualCriterion } = await import('./visual-direction/visual-rules-task');
    await ensureVisualCriterion(taskId);
    return null;
  } catch (err) {
    log.warn({ err, taskId }, '[WorkflowOrchestrator] visual criterion not added — holding');
    const reason = err instanceof Error ? err.message : String(err);
    const error = `見た目の条件を追加できないため、次の回でやり直します（${reason}）`;
    return { success: false, skipped: true, role, status: 'draft' as WorkflowStatus, error };
  }
}

/**
 * Run the intake gate and the visual-direction question for a task about to
 * start its research. The task is refreshed in place with what intake saved.
 *
 * @param task - The resolved task / 解決済みタスク
 * @param taskId - Task id / タスクID
 * @param role - The role that would run / 実行予定の役
 * @returns The early result when the task must stop, else null / 止める場合の結果
 */
export async function runIntakeStage(
  task: ResolvedTask,
  taskId: number,
  role: WorkflowRole,
): Promise<WorkflowAdvanceResult | null> {
  // Intake quality gate — runs once, just before the first (research) phase.
  // Enriches a thin spec and, per policy, pauses for a single clarifying
  // question (returns early to awaiting_question) or proceeds on best-guess.
  // Fail-open: any error here must NOT block the workflow — fall through to
  // research. Idempotent, so re-entry after a question is answered is safe.
  try {
    const { ensureIntakeReady } = await import('../intake');
    const intake = await ensureIntakeReady(taskId);
    if (intake.status === 'awaiting_question') {
      return {
        success: true,
        role,
        status: 'awaiting_question' as WorkflowStatus,
        output:
          intake.message ?? '仕様が不十分なため確認の質問を作成しました（回答後に再開します）',
      };
    }
  } catch (err) {
    log.warn(
      { err, taskId },
      '[WorkflowOrchestrator] intake gate failed — proceeding to research (fail-open)',
    );
  }
  // NOTE: Other tasks skip it entirely, so a failing read below still surfaces as before.
  const { isVisualRulesTaskTitle } = await import('./visual-direction/visual-rules-project');
  const hold = isVisualRulesTaskTitle(task.title ?? '')
    ? await visualRulesStop(taskId, role)
    : null;
  if (hold) return hold;
  // Intake can persist new criteria. Refresh the execution input too, including
  // when the user pinned the mode and provisional mode selection is skipped.
  const freshSpec = await prisma.task.findUnique({
    where: { id: taskId },
    select: {
      title: true,
      description: true,
      goals: true,
      constraints: true,
      acceptanceCriteria: true,
      complexityScore: true,
    },
  });
  if (!freshSpec) throw new Error('Task specification unavailable after intake');
  Object.assign(task, freshSpec);
  return visualDirectionStop(task, role);
}
