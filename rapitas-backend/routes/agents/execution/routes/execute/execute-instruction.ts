/**
 * execution/execute/execute-instruction
 *
 * Decides whether a manual execution runs in research-only mode and builds the
 * instruction the agent receives (research prompt, or the full instruction
 * with workflow enforcement and the hypothesis ledger). Not responsible for
 * launching the agent. Moved verbatim out of execute-route.ts (file-size
 * limit, task 1588).
 */
import { prisma } from '../../../../../config/database';
import { createLogger } from '../../../../../config/logger';
import { parseSpecArray } from '../../../../../utils/common';
import { buildResearchPrompt } from '../../research/research-prompt-builder';
import { buildFullInstruction } from '../../shared/instruction-builder';
import { narrowWorkflowMode } from '../../../../../services/workflow/workflow-types.guards.generated';
import { buildHypothesisContext } from '../../../../../services/workflow/workflow-hypothesis-context';
import { readPromptLanguage } from '../../../../../services/system/prompt-language-store';
import type { TaskForExecution } from '../../../../../services/task/task-resolver';
import type { ResolvedRoleAgent } from '../../../../../services/workflow/role-resolver';
import type { ExecuteRequestBody } from './execute-preconditions';

const log = createLogger('routes:agent-execution:execute');

/**
 * Build the instruction for a manual execution.
 *
 * @param p.task - Task being executed / 実行するタスク
 * @param p.taskIdNum - Task id / タスクID
 * @param p.body - Request body / リクエスト本文
 * @param p.roleAgent - Resolved workflow role / 解決したロール
 * @param p.agentConfigId - Agent that will run / 実行するエージェント
 * @param p.worktreePath - Worktree the agent runs in / 作業ツリー
 * @param p.workflowDisabled - Effective workflow-disabled flag / ワークフロー無効か
 * @returns The instruction and whether the run is research-only / 指示文と調査専用か
 */
export async function buildExecuteInstruction(p: {
  task: TaskForExecution;
  taskIdNum: number;
  body: ExecuteRequestBody;
  roleAgent: ResolvedRoleAgent | null;
  agentConfigId: number | undefined;
  worktreePath: string;
  workflowDisabled: boolean;
}): Promise<{ fullInstruction: string; researchMode: boolean }> {
  const { task, taskIdNum, roleAgent, worktreePath } = p;
  const { instruction, sessionId, optimizedPrompt, attachments } = p.body;
  const resolvedAgentConfigId = p.agentConfigId;
  // Research mode is entered when the caller explicitly requests it OR when
  // the task is in the planning-stage workflow state (no plan.md yet).
  const isResearchMode = p.body.mode === 'research';

  // NOTE: Workflow enforcement is suppressed when:
  //   - this execution is part of a workflow phase (orchestrator handles it)
  //   - the user passed an explicit `instruction` (free-form override)
  //   - an existing plan.md exists for this task (continuation past planning)
  //   - the resolved agent is codex (codex CLI fundamentally ignores
  //     "save plan and stop" instructions and always tries to implement;
  //     fighting it via prompts results in repeated revert loops). Codex
  //     runs without enforcement and the post-handler reviews the diff
  //     directly, mirroring how an engineer would use codex interactively.
  const existingPlan = await prisma.workflowFile
    .findFirst({ where: { taskId: taskIdNum, fileType: 'plan' }, select: { id: true } })
    .catch(() => null);
  // A prior research.md — so the prompt can tell the agent to reuse it on a
  // re-run instead of regenerating (see buildFullInstruction reuse section).
  const existingResearch = await prisma.workflowFile
    .findFirst({ where: { taskId: taskIdNum, fileType: 'research' }, select: { id: true } })
    .catch(() => null);
  const isContinuation = !!sessionId;
  const resolvedAgentConfig = resolvedAgentConfigId
    ? await prisma.aIAgentConfig
        .findUnique({ where: { id: resolvedAgentConfigId }, select: { agentType: true } })
        .catch(() => null)
    : null;
  const isCodexAgent = resolvedAgentConfig?.agentType === 'codex';

  // CRITICAL: When the resolved role is investigation-class
  // (researcher / planner) AND the agent is codex, downgrade
  // automatically to RESEARCH MODE. Without this, codex's
  // workflow-enforcement bypass would let it run implementation despite
  // being assigned the planner role — exactly the failure the user
  // reported. The downgrade applies even if the caller didn't pass
  // `mode: 'research'` explicitly.
  const investigationRoles = new Set(['researcher', 'planner']);
  const isInvestigationRole = !!roleAgent?.role && investigationRoles.has(roleAgent.role);

  // ALSO downgrade to research-only when the researcher's configured agent
  // differs from the planner's — otherwise the
  // workflow-enforcement injection tells the SAME researcher CLI to do
  // research + plan in one shot, silently bypassing the planner role's
  // configured agent. Splitting the phases lets each role run with its
  // own agent (and provider).
  let researcherPlannerSplit = false;
  if (roleAgent?.role === 'researcher' && resolvedAgentConfigId) {
    try {
      const downstream = await prisma.workflowRoleConfig.findMany({
        where: { role: { in: ['planner'] } },
        select: { role: true, agentConfigId: true, isEnabled: true },
      });
      researcherPlannerSplit = downstream.some(
        (r) => r.isEnabled && r.agentConfigId && r.agentConfigId !== resolvedAgentConfigId,
      );
    } catch {
      researcherPlannerSplit = false;
    }
  }

  const shouldForceResearch =
    !isResearchMode &&
    !instruction &&
    !isContinuation &&
    isInvestigationRole &&
    (isCodexAgent || researcherPlannerSplit);
  const effectiveResearchMode = isResearchMode || shouldForceResearch;
  if (shouldForceResearch) {
    const reason = isCodexAgent
      ? 'codex CLI does not honor "plan and stop"'
      : 'downstream phase (planner) is configured with a different agent — splitting researcher from planner so each role uses its own agent';
    log.warn(`[API] Task ${taskIdNum}: role=${roleAgent?.role} → research-only mode (${reason}).`);
  }

  // In research mode, workflow injection is unnecessary and harmful — codex
  // gets a clean research-only prompt; we capture output via -o tempfile
  // and revert any code changes after the run.
  const enforceWorkflow =
    !effectiveResearchMode && !instruction && !isContinuation && !existingPlan && !isCodexAgent;
  if (effectiveResearchMode) {
    log.info(
      `[API] Task ${taskIdNum}: RESEARCH MODE active — skipping deps install / verification / plan.md gating. Any code change will be reverted.`,
    );
  } else if (isCodexAgent && !instruction && !isContinuation) {
    log.info(
      `[API] Task ${taskIdNum}: codex agent detected — running without workflow enforcement (codex CLI does not respect "plan and stop" instructions). Diff will be reviewed by post-handler.`,
    );
  }

  const promptLanguage = readPromptLanguage();
  const taskSpec = {
    goals: parseSpecArray(task.goals),
    constraints: parseSpecArray(task.constraints),
    acceptanceCriteria: parseSpecArray(task.acceptanceCriteria),
  };
  // The hypothesis ledger (仮説台帳) — buildRoleContext already injects this
  // for the auto-run orchestrator's per-phase dispatch (workflow-orchestrator.ts),
  // but THIS manual "実行" button path builds its own separate prompt below and
  // never included it, so hypotheses were only ever filed while a theme's
  // auto-run was active. Skipped in research mode (buildResearchPrompt is a
  // completely separate template) and when the workflow is disabled (no
  // research.md is ever saved in that mode, so there's nothing to attach a
  // `## 仮説` section to).
  const hypothesisContext =
    enforceWorkflow && !p.workflowDisabled
      ? await buildHypothesisContext(taskIdNum, promptLanguage).catch(() => '')
      : '';

  const fullInstruction = effectiveResearchMode
    ? buildResearchPrompt(task.title, task.description ?? '', worktreePath)
    : buildFullInstruction({
        taskTitle: task.title,
        taskDescription: task.description,
        instruction,
        optimizedPrompt,
        attachments,
        workingDirectory: worktreePath,
        taskId: taskIdNum,
        enforceWorkflow,
        taskSpec,
        hasResearch: !!existingResearch,
        hasPlan: !!existingPlan,
        language: promptLanguage,
        // Lightweight tasks skip the plan phase: the workflow injection becomes
        // research → implement (no plan.md) instead of research → plan → stop.
        workflowMode: narrowWorkflowMode(task.workflowMode, 'standard'),
        workflowDisabled: p.workflowDisabled,
        hypothesisContext,
      });
  return { fullInstruction, researchMode: effectiveResearchMode };
}
