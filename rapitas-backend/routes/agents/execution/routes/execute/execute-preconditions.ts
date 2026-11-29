/**
 * execution/execute/execute-preconditions
 *
 * The checks POST /tasks/:id/execute runs before a session exists: complexity
 * auto-analysis, working-directory and git-ref validation, the intake gate and
 * the base-branch record — plus the DB/worktree setup and the dependency
 * install around it. Each returns a value; the route alone writes the HTTP
 * status and releases the execution lock. Moved verbatim out of
 * execute-route.ts (file-size limit, task 1588).
 */
import { join } from 'path';
import { prisma } from '../../../../../config/database';
import { createLogger } from '../../../../../config/logger';
import { getProjectRoot } from '../../../../../config';
import { analyzeTaskComplexity } from '../../../../../services/workflow/complexity-analyzer';
import { parseSpecArray } from '../../../../../utils/common';
import { assertSafeGitRef } from '../../../../../utils/common/branch-name-generator';
import type { TaskForExecution } from '../../../../../services/task/task-resolver';
import {
  prepareWorktreeDependencies,
  taskNeedsDependencies,
} from '../../../../../services/agents/orchestrator/git-operations/worktree/dependency-installer';
import { executeSetup, type SetupResult } from '../../shared/execute-setup';
import type { AttachmentDescriptor } from '../../shared/instruction-builder';

const log = createLogger('routes:agent-execution:execute');

/** Request body of POST /tasks/:id/execute. */
export interface ExecuteRequestBody {
  agentConfigId?: number;
  workingDirectory?: string;
  timeout?: number;
  instruction?: string;
  branchName?: string;
  /**
   * Base branch the new feature branch is cut FROM and the PR targets.
   * When omitted, falls back to the theme's defaultBranch (then 'develop').
   * The new branch is created from `origin/<baseBranch>` and the PR is
   * opened against the same branch (branch-from === PR-into).
   */
  baseBranch?: string;
  useTaskAnalysis?: boolean;
  optimizedPrompt?: string;
  sessionId?: number;
  attachments?: AttachmentDescriptor[];
  /**
   * Execution mode. `research` runs the agent as a strict
   * investigation-only role: no dependency install, no test/build/lint
   * execution, no plan.md gating, ANY git diff is reverted, and the
   * agent's final assistant message is captured to research.md
   * server-side. `development` is the default implementation mode.
   */
  mode?: 'research' | 'development';
}

/**
 * An early response the route must return (after releasing its lock).
 * `failSession` asks the route to mark the already-created session failed.
 */
export interface ExecuteStop {
  status?: number;
  body: Record<string, unknown>;
  failSession?: boolean;
}

/**
 * Run the pre-session checks of a manual execution.
 *
 * @param p.task - Task being executed (mutated with a fresh complexity score) / 実行するタスク
 * @param p.taskIdNum - Task id / タスクID
 * @param p.body - Request body / リクエスト本文
 * @param p.workflowDisabled - Effective workflow-disabled flag / ワークフロー無効か
 * @returns The working directory and base branch, or the response to stop with / 作業ディレクトリと基準ブランチ、または停止応答
 */
export async function checkExecutePreconditions(p: {
  task: TaskForExecution;
  taskIdNum: number;
  body: ExecuteRequestBody;
  workflowDisabled: boolean;
}): Promise<{ ok: true; workDir: string; resolvedBaseBranch: string } | { stop: ExecuteStop }> {
  const { task, taskIdNum, body } = p;
  const { workingDirectory, instruction, sessionId, branchName, baseBranch } = body;
  // Auto-analyze complexity if not yet scored (skipped when the workflow is
  // disabled — there's no phase-based mode to pick for a direct-implementation run).
  if (!p.workflowDisabled && task.complexityScore === null && !task.workflowModeOverride) {
    try {
      const complexityInput = {
        title: task.title,
        description: task.description,
        estimatedHours: task.estimatedHours,
        labels: parseSpecArray(task.labels),
        priority: task.priority,
        themeId: task.themeId,
        goals: parseSpecArray(task.goals),
        constraints: parseSpecArray(task.constraints),
        acceptanceCriteria: parseSpecArray(task.acceptanceCriteria),
      };
      const analysisResult = analyzeTaskComplexity(complexityInput);
      // Map the score to a mode using the DB-configured complexity ranges
      // (UI-editable) rather than the hardcoded 35/70 split.
      const { getAllModeSettings, recommendModeFromSettings } =
        await import('../../../../../services/workflow/workflow-mode-config');
      const recommendedMode = recommendModeFromSettings(
        analysisResult.complexityScore,
        await getAllModeSettings(),
      );
      await prisma.task.update({
        where: { id: taskIdNum },
        data: { complexityScore: analysisResult.complexityScore, workflowMode: recommendedMode },
      });
      task.complexityScore = analysisResult.complexityScore;
      task.workflowMode = recommendedMode;
    } catch (error) {
      log.error({ err: error }, `[API] Failed to analyze task complexity for task ${taskIdNum}`);
    }
  }

  if (!task.theme?.isDevelopment && !workingDirectory) {
    return {
      stop: {
        status: 400,
        body: {
          error:
            'Only tasks belonging to themes set in development projects can be executed. Please check theme settings.',
        },
      },
    };
  }

  // CRITICAL: Require explicit workingDirectory to prevent accidental modification of rapitas source
  const workDir = workingDirectory || task.theme?.workingDirectory;
  if (!workDir) {
    return {
      stop: {
        status: 400,
        body: {
          error:
            'Task theme must have workingDirectory configured. Please set the working directory in theme settings to prevent accidental modification of rapitas source code.',
        },
      },
    };
  }

  // NOTE: Log warning when workingDirectory overlaps with rapitas project — allowed but flagged
  const projectRoot = getProjectRoot();
  if (workDir === projectRoot || workDir.startsWith(join(projectRoot, 'rapitas-'))) {
    log.warn(
      `[API] Task ${taskIdNum}: workingDirectory overlaps with rapitas project (${workDir}). Proceeding as user-intended.`,
    );
  }

  log.info(`[API] Executing task ${taskIdNum} in working directory: ${workDir}`);

  // Intake quality gate (manual-run path). The auto-run orchestrator runs this
  // BEFORE dispatching research (workflow-orchestrator draft→researcher branch);
  // the manual "実行" path dispatches the researcher agent DIRECTLY, so without
  // this a thin-spec draft task would skip the clarifying question entirely.
  // Only gate a FRESH draft run (not a continuation/`sessionId`, not an ad-hoc
  // `instruction` run). Fail-open: never block execution on a gate error.
  if (task.workflowStatus === 'draft' && !instruction && !sessionId) {
    try {
      const { ensureIntakeReady } = await import('../../../../../services/intake');
      const intake = await ensureIntakeReady(taskIdNum);
      if (intake.status === 'awaiting_question') {
        log.info(
          `[API] Task ${taskIdNum}: intake gate raised a clarifying question — pausing before research (no agent launched).`,
        );
        return {
          stop: {
            body: {
              success: true,
              status: 'awaiting_question',
              workflowStatus: 'awaiting_question',
              message:
                intake.message ??
                '仕様が不十分なため確認の質問を作成しました（回答されるまで先に進みません）',
            },
          },
        };
      }
    } catch (err) {
      log.warn(
        { err, taskId: taskIdNum },
        '[API] intake gate failed — proceeding to research (fail-open)',
      );
    }
  }

  // Resolve the base branch: explicit request value → theme default → develop.
  // It is used both as the branch-from base (worktree) AND the PR target, so
  // the two always match. Persisting it to agentExecutionConfig.targetBranch
  // is what makes the later auto-PR open against the chosen base.
  // Reject shell-metacharacter / traversal payloads in caller-supplied refs
  // BEFORE they reach any git command (defense-in-depth with the array-form
  // git calls). branchName/baseBranch flow into worktree creation.
  try {
    if (typeof branchName === 'string' && branchName.trim()) {
      assertSafeGitRef(branchName.trim(), 'branchName');
    }
    if (typeof baseBranch === 'string' && baseBranch.trim()) {
      assertSafeGitRef(baseBranch.trim(), 'baseBranch');
    }
  } catch (refErr) {
    return {
      stop: {
        status: 400,
        body: { error: refErr instanceof Error ? refErr.message : 'Invalid branch name' },
      },
    };
  }

  const resolvedBaseBranch =
    (typeof baseBranch === 'string' && baseBranch.trim()) || task.theme?.defaultBranch || 'develop';
  await prisma.agentExecutionConfig
    .updateMany({ where: { taskId: taskIdNum }, data: { targetBranch: resolvedBaseBranch } })
    .catch((err) => log.warn({ err, taskIdNum }, '[API] Failed to persist targetBranch'));
  return { ok: true, workDir, resolvedBaseBranch };
}

/**
 * Create the session and worktree, mapping a failure to its response.
 *
 * @param params - executeSetup parameters / executeSetup の引数
 * @returns The setup result, or the response to stop with / 準備結果、または停止応答
 */
export async function runExecuteSetup(
  params: Parameters<typeof executeSetup>[0],
): Promise<{ ok: true; setup: SetupResult } | { stop: ExecuteStop }> {
  try {
    return { ok: true, setup: await executeSetup(params) };
  } catch (setupError) {
    const prismaCode = (setupError as Record<string, unknown>)?.code;
    if (prismaCode) {
      return {
        stop: {
          status: 500,
          body: {
            error: 'Database query error occurred',
            code: prismaCode,
            details: setupError instanceof Error ? setupError.message : String(setupError),
          },
        },
      };
    }
    // Worktree creation failure
    return {
      stop: { body: { error: 'Failed to create worktree', branchName: params.branchName } },
    };
  }
}

/**
 * Install worktree dependencies when the task needs them.
 *
 * A rapitas worktree only links the main node_modules, so the install runs in
 * the BACKGROUND and the CLI launches in parallel — that avoids the 30-90s
 * "first log appears late" problem. A generated project may need a real
 * install and is waited for instead; see prepareWorktreeDependencies for the
 * measurement behind the split. Research mode skips it entirely: the agent is
 * read-only and cannot run vitest/build/install commands anyway.
 *
 * @param p.task - Task being executed / 実行するタスク
 * @param p.taskIdNum - Task id / タスクID
 * @param p.executionDir - Worktree path / 作業ツリーのパス
 * @param p.researchMode - Whether the run is research-only / 調査専用か
 */
export async function prepareExecutionDependencies(p: {
  task: TaskForExecution;
  taskIdNum: number;
  executionDir: string;
  researchMode: boolean;
}): Promise<void> {
  if (!p.researchMode && taskNeedsDependencies(p.task.title, p.task.description)) {
    const prepMode = await prepareWorktreeDependencies(p.executionDir, (error) => {
      log.warn(
        { err: error, taskId: p.taskIdNum },
        `[API] Dependency install failed; verification commands may fail`,
      );
    });
    log.info(`[API] Task ${p.taskIdNum}: dependency install ${prepMode}`);
  } else {
    log.info(
      `[API] Task ${p.taskIdNum}: skipping dependency install (task heuristic indicates no JS code change)`,
    );
  }
}
