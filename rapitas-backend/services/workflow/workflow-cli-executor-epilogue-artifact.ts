/**
 * Workflow CLI Executor Epilogue — Artifact
 *
 * The artifact half of a CLI phase epilogue: harvests the agent's final
 * message into the workflow file, reads it back (with the stdout-extraction
 * fallback), and runs the structural validation and research complexity.
 * Not responsible for status changes (workflow-cli-executor-epilogue-advance.ts)
 * or for the critic and approval steps (workflow-cli-executor-epilogue.ts).
 */
import { prisma } from '../../config';
import { createLogger } from '../../config/logger';
import type { AgentOrchestrator } from '../agents/agent-orchestrator';
import {
  readWorkflowFile,
  writeWorkflowFile,
  extractMarkdownFromOutput,
} from './workflow-file-utils';
import type { RoleTransition } from './workflow-types';
import { validateOutputWithMeasured } from './workflow-cli-executor-helpers';
import { requirementReplannedSince } from './requirement-replan-guard';
import { notifyVerifySaved } from './verify-post-save-wait';

// NOTE: Same logger name as the executor body — keeps the observed log `name`
// field identical after the file split.
const log = createLogger('workflow-cli-executor');

type ExecuteTaskResult = Awaited<ReturnType<AgentOrchestrator['executeTask']>>;

/**
 * Harvest an investigation-phase agent's clean final message into the
 * workflow artifact (research/plan/verify.md), skipping the save when a
 * phase critic already rejected this artifact mid-run.
 *
 * @param params - Harvest inputs (task, transition, execute result, phase kind, start time) / ハーベスト入力一式
 */
export async function harvestInvestigationOutput(params: {
  taskId: number;
  transition: RoleTransition;
  result: ExecuteTaskResult;
  isInvestigationPhase: boolean;
  phaseStartedAt: Date;
}): Promise<void> {
  const { taskId, transition, result, isInvestigationPhase, phaseStartedAt } = params;
  if (await requirementReplannedSince(prisma, taskId, phaseStartedAt)) {
    log.info(
      { taskId },
      '[WorkflowCLIExecutor] Replan superseded this phase; skipping artifact harvest',
    );
    return;
  }

  // Investigation-phase harvest: capture stdout (result.output) and save it
  // to the workflow API as <outputFile>.md. codex `exec` writes the final
  // assistant message to stdout for any --sandbox mode, so this works
  // even with read-only sandbox where codex itself cannot write files.
  // Prefer the agent's CLEAN final message (stream-json `result` event) over
  // the raw outputBuffer. outputBuffer concatenates every streamed assistant
  // delta, tool-result display, and status line — which polluted research.md /
  // plan.md with mid-run narration ("研究レポートを書き出します…"), false-start
  // blocks, and tool dumps. finalMessage is just the final report.
  const rawInvestigation = result.finalMessage?.trim() || result.output?.trim();
  if (!isInvestigationPhase || !transition.outputFile || !rawInvestigation) return;
  // Never persist raw agent logs into the .md. When the agent crashes (e.g.
  // "Uncaught ReferenceError: Workflow is not defined") finalMessage is empty
  // and result.output is the full log-laden stdout buffer — extract the clean
  // report and quality-gate it. A null result (log-only output) means we write
  // NOTHING, so the phase fails cleanly instead of producing a poisoned file.
  const cleaned = extractMarkdownFromOutput(rawInvestigation, transition.outputFile);
  if (!cleaned) {
    log.warn(
      {
        taskId,
        role: transition.role,
        outputFile: transition.outputFile,
        rawChars: rawInvestigation.length,
        usedFinalMessage: !!result.finalMessage?.trim(),
      },
      '[WorkflowCLIExecutor] Agent output had no clean report (log-only) — skipping md write',
    );
    return;
  }
  // Critic-rejection guard: if the phase critic already REJECTED this
  // phase's artifact (rollback + archive) while the agent was finishing,
  // re-saving the agent's final message would RESURRECT the rejected
  // artifact byte-for-byte and flip the status forward again — exactly
  // how task 536's bounce loop never regenerated anything. Skip; the
  // bounced re-run produces the replacement.
  const { criticRejectedSince } = await import('./phase-critic/critic-rejection-guard');
  if (await criticRejectedSince(taskId, transition.outputFile, phaseStartedAt)) {
    log.warn(
      { taskId, role: transition.role, outputFile: transition.outputFile },
      '[WorkflowCLIExecutor] Critic rejected this artifact mid-phase — skipping harvest re-save (would resurrect the rejected content)',
    );
    return;
  }
  try {
    await writeWorkflowFile(taskId, transition.outputFile, cleaned);
    // Task 1803: this save never passes the HTTP route. Announced before anything else
    // is awaited, so the checks that follow cannot run into the phase limit.
    if (transition.outputFile === 'verify') notifyVerifySaved(taskId);
    log.info(
      {
        taskId,
        role: transition.role,
        outputFile: transition.outputFile,
        chars: cleaned.length,
        usedFinalMessage: !!result.finalMessage?.trim(),
      },
      '[WorkflowCLIExecutor] Captured clean report and saved to workflow API',
    );
  } catch (captureErr) {
    log.warn(
      { err: captureErr, taskId, role: transition.role },
      '[WorkflowCLIExecutor] Failed to save report to workflow API',
    );
  }
}

/**
 * Read the phase's artifact. A failed run may only be rescued by an artifact
 * it wrote; when none was saved, the report is extracted from stdout unless a
 * critic rejected it.
 *
 * @param params - Task, transition, execute result and phase start / 入力一式
 * @returns The artifact content, or null when there is none / 成果物の本文（無ければ null）
 */
export async function loadPhaseArtifact(params: {
  taskId: number;
  transition: RoleTransition & { outputFile: NonNullable<RoleTransition['outputFile']> };
  result: ExecuteTaskResult;
  phaseStartedAt: Date;
}): Promise<string | null> {
  const { taskId, transition, result, phaseStartedAt } = params;
  let fileContent = await readWorkflowFile(taskId, transition.outputFile);

  // A FAILED run may only be rescued by an artifact IT wrote. Task 901
  // (2026-09-13): the economy-tier verifier died on "Prompt is too long"
  // with 182 chars of output, the previous verify.md (⚠️ against an older
  // plan) was picked up here as this phase's output, "treated as success",
  // re-validated, and bounced the task into another self-repair round —
  // a loop with no new verification in it.
  if (!result.success && fileContent) {
    const artifact = await prisma.workflowFile
      .findFirst({
        where: { taskId, fileType: transition.outputFile },
        select: { updatedAt: true },
      })
      .catch(() => null);
    if (artifact && artifact.updatedAt.getTime() < phaseStartedAt.getTime()) {
      log.warn(
        {
          taskId,
          role: transition.role,
          outputFile: transition.outputFile,
          artifactUpdatedAt: artifact.updatedAt,
          phaseStartedAt,
        },
        '[WorkflowCLIExecutor] Agent failed and the existing artifact predates this phase — not reusing it',
      );
      fileContent = null;
    }
  }

  // Fallback: extract Markdown from raw output when agent did not save via API
  if (fileContent || !result.output || result.output.trim().length <= 100) return fileContent;
  // NOTE: A critic rejection archives the artifact, which makes
  // readWorkflowFile return null — without this guard the fallback would
  // re-extract the SAME rejected report from stdout and resurrect it,
  // defeating the harvest guard above through the back door.
  const { criticRejectedSince } = await import('./phase-critic/critic-rejection-guard');
  if (await criticRejectedSince(taskId, transition.outputFile, phaseStartedAt)) {
    log.warn(
      { taskId, role: transition.role, outputFile: transition.outputFile },
      '[WorkflowCLIExecutor] Critic rejected this artifact — skipping stdout-extraction fallback (would resurrect the rejected content)',
    );
    return null;
  }
  log.info(
    `[WorkflowCLIExecutor] ${transition.outputFile}.md not found, extracting from output (${result.output.length} chars)`,
  );
  const extractedContent = extractMarkdownFromOutput(result.output, transition.outputFile);
  if (!extractedContent) return null;
  try {
    await writeWorkflowFile(taskId, transition.outputFile, extractedContent);
    // Task 1803: same as the harvest above — the extracted report is saved from here.
    if (transition.outputFile === 'verify') notifyVerifySaved(taskId);
    log.info(`[WorkflowCLIExecutor] Saved extracted content (${extractedContent.length} chars)`);
    return extractedContent;
  } catch (fallbackErr) {
    // e.g. OpenSubtasksError from the choke-point guard — the phase
    // then reports no artifact instead of force-completing a parent.
    log.warn(
      { err: fallbackErr, taskId, outputFile: transition.outputFile },
      '[WorkflowCLIExecutor] Fallback save rejected by workflow-file guard',
    );
    return null;
  }
}

/**
 * Validate the artifact's structure (logged, fail-soft) and, for research.md,
 * apply the code-grounded complexity the researcher embedded.
 *
 * @param params - Task, transition and artifact content / 入力一式
 * @returns The structural validation result / 構造検証の結果
 */
export async function validatePhaseArtifact(params: {
  taskId: number;
  transition: RoleTransition & { outputFile: NonNullable<RoleTransition['outputFile']> };
  fileContent: string;
}): Promise<Awaited<ReturnType<typeof validateOutputWithMeasured>>> {
  const { taskId, transition, fileContent } = params;
  // Structural validation: ensure the artifact has the required sections
  // so the next role isn't handed an under-specified document. We log the
  // result for observability but still advance — fail-soft for now.
  const planForVerify =
    transition.outputFile === 'verify'
      ? await (await import('./plan-for-verify')).loadPlanContentForVerify(taskId)
      : undefined;
  const validation = await validateOutputWithMeasured(
    taskId,
    transition.outputFile,
    fileContent,
    planForVerify,
  );
  if (!validation.ok) {
    log.warn(
      {
        taskId,
        role: transition.role,
        outputFile: transition.outputFile,
        missingSections: validation.missingSections,
        severity: validation.severity,
      },
      `[WorkflowCLIExecutor] ${validation.summary}`,
    );
  }

  // Code-grounded complexity: the research agent assessed the task AFTER
  // inspecting the repo and embedded a 0-100 score in research.md. Persist it
  // + re-select the mode (both directions) via the shared helper so the
  // auto-run and manual (HTTP) paths refine identically.
  if (transition.outputFile === 'research') {
    try {
      const { applyResearchAssessedComplexity } = await import('./research-complexity');
      await applyResearchAssessedComplexity(taskId, fileContent);
    } catch (cErr) {
      log.warn(
        { err: cErr, taskId },
        '[WorkflowCLIExecutor] Failed to apply research-assessed complexity',
      );
    }
  }
  return validation;
}
