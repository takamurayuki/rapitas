/**
 * Workflow CLI Executor
 *
 * Executes CLI-type workflow agents (claude-code, codex, gemini) via
 * AgentOrchestrator. Resolves the working directory, builds the agent
 * prompt, delegates execution, and hands the result off to the epilogue /
 * post-processing modules. Not responsible for prompt text, worktree
 * resolution, or phase-status gating — see the sibling
 * workflow-cli-executor-* modules.
 */
import { prisma } from '../../config';
import { createLogger } from '../../config/logger';
import { ExecutionCancelledError } from '../agents/execution-cancelled-error';
import { AgentOrchestrator } from '../agents/agent-orchestrator';
import { resolveTaskWithTheme } from '../task/task-resolver';
import { getAgentTimeoutMs } from '../agents/execution-timeouts';
import type { RoleTransition, WorkflowAdvanceResult } from './workflow-types';
import { resolveExecutionWorkdir } from './workflow-cli-executor-worktree';
import { selectExecutionPrompt } from './resume-prompt/resume-prompt-select';
import { prepareWorktreeForAgent } from './workflow-worktree-setup';
import { readAgentsMdConstraints } from './workflow-agents-md-context';
import { harvestInvestigationOutput, runPhaseEpilogue } from './workflow-cli-executor-epilogue';
import { runPostProcessing } from './workflow-cli-executor-postprocess';
import { resolvePhaseResumeDecision } from './phase-session-resume';
import { finalizeAgentSession } from './workflow-cli-executor-session';
import { holdVerifyEpilogue } from './verify-stage/stage-recorder';
import { sessionExecution, withStageOwner } from './verify-stage/stage-owner';
import { beginPreviewGeneration, stopAgentPreview } from '../agents/preview/preview-ownership';

const log = createLogger('workflow:cli-executor');

// Disk-existence guard for reusing a recorded worktree. Re-exported here so the
// existing worktree-reuse.test.ts import path keeps working; the single source
// of truth now lives in git-operations/worktree/worktree-usable so every execution entry
// point (orchestrator, continue-execution route) shares the same check.
export { canReuseWorktree } from '../agents/orchestrator/git-operations/worktree/worktree-usable';

/**
 * Execute a CLI agent (claude-code, codex, gemini) via AgentOrchestrator.
 *
 * The agent is given a prompt that includes language instructions and a curl
 * command to save its output via the workflow API. When the agent's own final
 * message is a clean report instead, extractMarkdownFromOutput recovers it as
 * a fallback (still saved via writeWorkflowFile, not a direct filesystem write).
 *
 * @param taskId - Task being processed; also the key for reading/writing its workflow artifacts. / 処理中のタスクID（成果物の読み書きキーも兼ねる）
 * @param task - Task title and description. / タスクのタイトルと説明
 * @param agentConfig - Agent configuration record. / エージェント設定レコード
 * @param systemPrompt - System prompt content. / システムプロンプト内容
 * @param context - Role context assembled by buildRoleContext. / buildRoleContextで組み立てられたロールコンテキスト
 * @param transition - Current role transition definition. / 現在のロール遷移定義
 * @param language - Output language. / 出力言語
 * @param advanceWorkflow - Callback to start the next phase (for auto-advance). / 次フェーズを開始するコールバック
 * @param getOrCreateDevConfig - Callback to resolve the dev config record. / devConfigレコードを解決するコールバック
 * @param assertOwnership - Throws when this run lost its claim. / 取得を失っていれば例外
 * @param forceFullPrompt - Send the full body (another agent config took over). / 全文を送る
 * @returns Phase execution result. / フェーズ実行結果
 */
export async function executeCLIAgent(
  taskId: number,
  task: { title: string; description: string | null },
  agentConfig: { id: number; agentType: string; name: string; modelId: string | null },
  systemPrompt: string,
  context: string,
  transition: RoleTransition,
  language: 'ja' | 'en',
  advanceWorkflow: (taskId: number, language: 'ja' | 'en') => Promise<WorkflowAdvanceResult>,
  getOrCreateDevConfig: (taskId: number) => Promise<{ id: number }>,
  assertOwnership?: () => void,
  forceFullPrompt?: boolean,
): Promise<WorkflowAdvanceResult> {
  const orchestrator = AgentOrchestrator.getInstance(prisma);

  // NOTE: Resolve workingDirectory from theme — implementation runs in the target project,
  // not in the rapitas project itself. Workflow files (plan.md, verify.md) are saved
  // separately via the workflow API regardless of cwd.
  const taskWithTheme = await resolveTaskWithTheme(taskId);

  const workdir = await resolveExecutionWorkdir({
    taskId,
    transition,
    orchestrator,
    taskWithTheme,
  });
  if (workdir.abort) return workdir.abort;
  const { resolvedWorktreePath, resolvedBranchName, effectiveWorkDir } = workdir;
  // Target repository's OWN AGENTS.md — never rapitas' own (task 892 premise
  // #4: fixing rapitas-specific rules onto other themes previously caused a
  // false-investigation incident, task580 in workflow-cli-executor-worktree.ts).
  const agentsMd = readAgentsMdConstraints(effectiveWorkDir, agentConfig.agentType);
  const devConfig = await getOrCreateDevConfig(taskId);
  assertOwnership?.();
  // NOTE: After the ownership check so a run that lost its claim never touches the worktree.
  // Runs once before launch for implementer / verifier; never throws, so a failed
  // setup leaves the prompt as before and the agent runs the script itself.
  const { ready: worktreeReady } = await prepareWorktreeForAgent({
    workdir: resolvedWorktreePath ?? null,
    role: transition.role,
  });
  const session = await prisma.agentSession.create({
    data: {
      configId: devConfig.id,
      mode: `workflow-${transition.role}`,
      status: 'active',
      // Persist the worktree path on the session so post-handlers
      // (auto-commit / PR) and the reset-route worktree cleanup can find it.
      worktreePath: resolvedWorktreePath ?? undefined,
      branchName: resolvedBranchName ?? undefined,
    },
  });

  // Investigation phases (research/plan) MUST run with read-only
  // sandbox so codex (and any other CLI agent) cannot modify code. The
  // agent's final message is captured via codex `-o <file>` (a temp file
  // we then upload to the workflow API server-side). This is the official
  // safe pattern: codex CANNOT save the md itself, the OS guarantees it.
  const isInvestigationPhase = transition.role === 'researcher' || transition.role === 'planner';

  // Repair bounce: continue the CLI session this role already built — unless
  // its only resumable session was exhausted by a prompt-too-long failure, in
  // which case cold-start with a SHORT structured handoff prompt instead of
  // replaying the same oversized context that caused the failure (task 900).
  const resumeDecision = await resolvePhaseResumeDecision({
    taskId,
    role: transition.role,
    workingDirectory: effectiveWorkDir,
    agentType: agentConfig.agentType,
  });
  // Task 1779: a resumed conversation already holds the instructions, so only
  // what changed is sent; every doubt resolves to the full body.
  const selection = await selectExecutionPrompt({
    taskId,
    sessionId: session.id,
    task,
    agentType: agentConfig.agentType,
    language,
    systemPrompt,
    context,
    transition,
    agentsMd,
    workflowStatus: taskWithTheme?.workflowStatus,
    resumeDecision,
    forceFullPrompt,
    worktreeReady,
  });

  // For the harvest guard below: a critic rejection recorded AFTER this point
  // means the artifact this phase produced was already judged and bounced.
  const phaseStartedAt = new Date();

  // Everything past this point is wrapped so the session reaches a terminal
  // status on the success path, the failure path, AND when the epilogue /
  // post-processing throws. `finally` performs a side effect only — it never
  // returns or throws, so the original result/exception propagates unchanged.
  let sessionSucceeded = false;
  let sessionCancelled = false;
  // The execution row turns `completed` before the epilogue registers any stage.
  const releaseEpilogue = transition.role === 'verifier' ? holdVerifyEpilogue(taskId) : undefined;
  let previewGeneration: number | undefined;
  try {
    assertOwnership?.();
    previewGeneration = beginPreviewGeneration(taskId);
    const result = await orchestrator.executeTask(
      {
        id: taskId,
        title: `[${transition.role}] ${task.title}`,
        description: selection.prompt,
        workingDirectory: effectiveWorkDir,
      },
      {
        taskId,
        sessionId: session.id,
        assertExecutionAllowed: assertOwnership,
        agentConfigId: agentConfig.id,
        workingDirectory: effectiveWorkDir,
        modelIdOverride: agentConfig.modelId || undefined,
        resumeSessionId: resumeDecision.sessionId ?? undefined,
        freshSessionPrompt: selection.freshSessionPrompt,
        // Role-aware wall-clock cap: implementer gets 2x the base (task 546).
        timeout: getAgentTimeoutMs(transition.role),
        autoCompleteTask: false,
        // Verifiers need shell access for checks and workflow artifact saves.
        // Their no-code result policy is selected by the output type below.
        investigationMode: isInvestigationPhase,
        // Phase-specific output type. Drives codex's positional headline
        // (`# 調査レポート` vs `# 実装計画` vs `# レビュー指摘`) so each
        // role's CLI invocation produces an artifact in the correct shape.
        // Without this, planner phases were force-shaped as research reports
        // and the validator flagged plan.md for missing 設計判断の根拠 /
        // 実装チェックリスト sections.
        investigationOutputType:
          transition.outputFile === 'plan'
            ? 'plan'
            : transition.outputFile === 'verify'
              ? 'verify'
              : 'research',
        // For investigation phases, codex writes its final message to a TEMP
        // file via -o. We read that temp file after the run and upload it to
        // the workflow API ourselves — codex never gets to touch the
        // workflow file path directly. (outputLastMessageFile is currently
        // always unused — no CLI path sets a temp file — but the option is
        // kept wired for when one does.)
        outputLastMessageFile: undefined,
      },
    );
    // Before the epilogue, which may start the next run that reads this record.
    await selection.commit(result);

    assertOwnership?.();
    // Attempt summary (task 900): character/byte length + session-reuse +
    // model + end-reason as ONE structured log record, never the prompt body
    // or errorMessage full text — used to diagnose resume/cold-start behavior
    // without leaking task input into logs.
    log.info(
      {
        taskId,
        role: transition.role,
        attemptId: session.id,
        promptMode: selection.mode,
        promptChars: selection.prompt.length,
        promptBytes: Buffer.byteLength(selection.prompt, 'utf8'),
        sessionReused: resumeDecision.sessionId !== null,
        coldStartReason: resumeDecision.coldStartReason,
        requestedModel: agentConfig.modelId ?? 'auto',
        actualModel: result.modelName ?? null,
        endReason: result.failureType ?? (result.success ? 'success' : 'failed'),
      },
      '[WorkflowCLIExecutor] Attempt summary',
    );

    await harvestInvestigationOutput({
      taskId,
      transition,
      result,
      isInvestigationPhase,
      phaseStartedAt,
    });

    assertOwnership?.();
    const epilogue = () =>
      runPhaseEpilogue({
        taskId,
        transition,
        session,
        result,
        resolvedWorktreePath,
        language,
        phaseStartedAt,
      });
    const { effectiveSuccess, phaseStatus, phaseError, superseded } = await (releaseEpilogue
      ? withStageOwner(taskId, () => sessionExecution(session.id), epilogue)
      : epilogue());

    releaseEpilogue?.();
    sessionSucceeded = effectiveSuccess;
    const finalResult: WorkflowAdvanceResult = {
      success: effectiveSuccess,
      ...(superseded ? { superseded: true } : {}),
      role: transition.role,
      status: phaseStatus,
      output: result.output,
      error: effectiveSuccess ? undefined : phaseError,
    };

    assertOwnership?.();
    await runPostProcessing({
      taskId,
      transition,
      session,
      language,
      effectiveSuccess,
      phaseStatus,
      isInvestigationPhase,
      advanceWorkflow,
    });

    return finalResult;
  } catch (error) {
    sessionCancelled = error instanceof ExecutionCancelledError;
    throw error;
  } finally {
    releaseEpilogue?.();
    // However the phase ended, the live preview its agent started must not outlive it.
    if (previewGeneration !== undefined) await stopAgentPreview(taskId, previewGeneration);
    await finalizeAgentSession(session.id, sessionSucceeded, sessionCancelled);
  }
}
