/**
 * execution/execute/execute-agent-selection
 *
 * Picks the agent and model a manual execution runs: tags the session with its
 * workflow role, applies the role's agent, routes the model, passes the budget
 * dispatch guard and aligns the agent with the model's provider. Returns a
 * stop instead of writing HTTP state; the route owns the status and the lock.
 * Moved out of execute-route.ts (file-size limit, task 1588).
 */
import { prisma } from '../../../../../config/database';
import { createLogger } from '../../../../../config/logger';
import {
  resolveAgentForTask,
  type ResolvedRoleAgent,
} from '../../../../../services/workflow/role-resolver';
import { guardBudgetBeforeDispatch } from '../../../../../services/workflow/budget-dispatch-guard';
import { tagSessionWorkflowRole } from '../../shared/session-mode';
import { alignAgentWithModelProvider } from '../../shared/model-provider-alignment';
import type { ExecuteStop } from './execute-preconditions';

const log = createLogger('routes:agent-execution:execute');

/** The agent and model a manual execution will run. */
export interface ExecutionAgentChoice {
  ok: true;
  roleAgent: ResolvedRoleAgent | null;
  agentConfigId: number | undefined;
  modelOverride: string | undefined;
}

/**
 * Resolve the agent and model for a manual execution of a task.
 *
 * @param p.taskIdNum - Task id / タスクID
 * @param p.sessionId - Session already created for the run / 作成済みセッションID
 * @param p.agentConfigId - Agent requested by the caller / 呼び出し元が指定したエージェント
 * @returns The choice, or a stop that also fails the session / 選択結果、またはセッションを失敗にする停止
 */
export async function selectExecutionAgent(p: {
  taskIdNum: number;
  sessionId: number;
  agentConfigId: number | undefined;
}): Promise<ExecutionAgentChoice | { stop: ExecuteStop }> {
  const { taskIdNum } = p;
  // Resolve which agent should run THIS task. The role-resolver consults:
  //   1. WorkflowRoleConfig (UI: AIエージェント管理ページ → ワークフローロール設定)
  //   2. Capability-based recommender (when role config is missing/disabled)
  // We also resolve the model: WorkflowRoleConfig.modelId → SmartRouter
  // auto-select when modelId is 'auto' or unset.
  let resolvedAgentConfigId = p.agentConfigId;
  let resolvedModelOverride: string | undefined;
  const roleAgent = await resolveAgentForTask(taskIdNum);

  // Tag the session with its workflow role (e.g. workflow-researcher). The
  // execute-route's run otherwise had a null session mode, so the FE could
  // not tell it was an auto-advancing phase: it showed "[完了] 実行が完了
  // しました" and stopped polling the moment this phase finished — even though
  // the orchestrator auto-advances to implement → verify (the agent keeps
  // running). With the mode set, the FE treats researcher/planner/
  // implementer as auto-advancing and keeps following the workflow until it
  // actually completes (verify → PR → done).
  // NOTE: A failed tag used to be a warning and the run went on with mode
  // null, which the completion writes then read as a single run (G2
  // routing1 re-review 7). The run is not started without its mode.
  if (roleAgent?.role && !(await tagSessionWorkflowRole(p.sessionId, roleAgent.role))) {
    return {
      stop: {
        status: 500,
        failSession: true,
        body: {
          success: false,
          error: 'Failed to record the workflow role on the session — execution was not started',
        },
      },
    };
  }
  if (roleAgent?.agentConfigId) {
    if (resolvedAgentConfigId !== roleAgent.agentConfigId) {
      log.info(
        `[API] Task ${taskIdNum}: WorkflowRoleConfig override — role=${roleAgent.role}, agentConfigId=${roleAgent.agentConfigId} (was ${resolvedAgentConfigId ?? 'default'})`,
      );
    }
    resolvedAgentConfigId = roleAgent.agentConfigId;
  }

  // Model selection: explicit roleAgent.modelId wins; otherwise SmartRouter
  // picks the best-fit model based on task complexity + budget + provider
  // preferences (cross-provider review bias mitigation included).
  let modelSource: 'routed' | 'explicit' | null = null;
  if (roleAgent?.modelId) {
    resolvedModelOverride = roleAgent.modelId;
    modelSource = 'explicit';
    log.info(
      { taskId: taskIdNum, role: roleAgent.role, model: resolvedModelOverride },
      '[API] Using per-role explicit model from WorkflowRoleConfig',
    );
  } else if (roleAgent?.shouldAutoSelectModel) {
    // Shared with the auto-run orchestrator (role-route-inputs) so a manual
    // run of the same phase gets the same model AND the same risk / retry /
    // evidence floors. This path used to call the router with provider
    // preferences only, which silently skipped every floor.
    const task = await prisma.task.findUnique({
      where: { id: taskIdNum },
      select: { title: true, description: true, labels: true, themeId: true },
    });
    if (task) {
      const { routeModelForRole } =
        await import('../../../../../services/workflow/role-route-inputs');
      const routed = await routeModelForRole({ taskId: taskIdNum, role: roleAgent.role, task });
      resolvedModelOverride = routed.modelId;
      modelSource = 'routed';
      log.info(routed.details, '[API] Auto-selected model via Smart Router (auto mode)');
    }
  }

  // Task 1588: the manual run passes the same budget guard as an auto-run
  // phase. An explicit model is not budget-capped, so it only gets the notice.
  if (roleAgent?.role && modelSource) {
    const budget = await guardBudgetBeforeDispatch({
      taskId: taskIdNum,
      role: roleAgent.role,
      modelId: resolvedModelOverride ?? null,
      modelSource,
      source: 'manual',
    });
    if (!budget.proceed) {
      return {
        stop: {
          status: 409,
          failSession: true,
          body: { success: false, code: 'BUDGET_VERIFIER_TIER_HOLD', error: budget.detail },
        },
      };
    }
  }

  // Switch the executor agent to one matching the chosen model's provider
  // (or drop a model it cannot run) — see model-provider-alignment.ts.
  if (resolvedModelOverride && resolvedAgentConfigId) {
    ({ agentConfigId: resolvedAgentConfigId, modelId: resolvedModelOverride } =
      await alignAgentWithModelProvider({
        taskId: taskIdNum,
        role: roleAgent?.role,
        agentConfigId: resolvedAgentConfigId,
        modelId: resolvedModelOverride,
      }));
  }
  return {
    ok: true,
    roleAgent,
    agentConfigId: resolvedAgentConfigId,
    modelOverride: resolvedModelOverride,
  };
}
