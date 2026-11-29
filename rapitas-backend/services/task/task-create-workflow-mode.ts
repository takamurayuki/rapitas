/**
 * TaskCreateWorkflowMode
 *
 * Picks the initial workflow mode of a newly created top-level task from its
 * complexity analysis and learned mode rules. Not responsible for creating the
 * task (task-create-helpers.ts), nor for the research-assessed complexity score.
 */
import type { PrismaClient } from '../../generated/prisma-postgres';
import { createLogger } from '../../config/logger';
import {
  analyzeTaskComplexityWithLearning,
  type TaskComplexityInput,
} from '../workflow/complexity-analyzer';

const logger = createLogger('task-create-helpers');

/** The created task, as far as the mode choice reads it. */
interface CreatedTask {
  id: number;
  taskLabels?: Array<{ label: { name: string } }>;
}

/** The create fields the complexity analysis reads. */
interface ModeAssignmentData {
  description?: string;
  estimatedHours?: number;
  priority?: string;
  themeId?: number;
  goals?: string[];
  constraints?: string[];
  acceptanceCriteria?: string[];
}

/**
 * Set the workflow mode of a new task. Never throws: a failed analysis must not
 * block task creation.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param createdTask - The task just created / 作成したタスク
 * @param title - Task title / タスクタイトル
 * @param data - Create fields / 作成フィールド
 */
export async function assignInitialWorkflowMode(
  prisma: InstanceType<typeof PrismaClient>,
  createdTask: CreatedTask,
  title: string,
  data: ModeAssignmentData,
): Promise<void> {
  // NOTE: Auto-assign workflow mode based on complexity analysis + learning history
  try {
    const complexityInput: TaskComplexityInput = {
      title,
      description: data.description || undefined,
      estimatedHours: data.estimatedHours || undefined,
      priority: (data.priority as 'low' | 'medium' | 'high' | 'urgent') || 'medium',
      // Real label names + theme + structured spec so every factor (and the
      // learning lookup) gets meaningful input instead of neutral defaults.
      labels: createdTask.taskLabels?.map((tl) => tl.label.name) ?? [],
      themeId: data.themeId,
      goals: data.goals,
      constraints: data.constraints,
      acceptanceCriteria: data.acceptanceCriteria,
    };
    const analysis = await analyzeTaskComplexityWithLearning(complexityInput);

    // Map the score to a mode via the DB-configured complexity ranges
    // (UI-editable) instead of the hardcoded 35/70 split.
    const { getAllModeSettings, recommendModeFromSettings } =
      await import('../workflow/workflow-mode-config');
    const settingsMode = recommendModeFromSettings(
      analysis.complexityScore,
      await getAllModeSettings(),
    );

    // Learned mode rules (nightly-generated from real outcomes) refine the
    // settings-based default. Creation-time only — a user changing the mode
    // later in the UI is the override and is never touched by rules.
    const { applyModeRules } = await import('../workflow/learning/workflow-learning-optimizer');
    const ruleDecision = await applyModeRules(
      { themeId: data.themeId ?? null },
      analysis.complexityScore,
      settingsMode,
    );
    const recommendedMode = ruleDecision.mode;
    if (ruleDecision.ruleIds.length > 0) {
      // Surface the rule application in the task's activity log so the user
      // can see WHY the mode differs from the complexity-range default.
      await prisma.activityLog
        .create({
          data: {
            taskId: createdTask.id,
            action: 'workflow_mode_rule_applied',
            metadata: JSON.stringify({
              baseMode: settingsMode,
              appliedMode: ruleDecision.mode,
              ruleIds: ruleDecision.ruleIds,
              reasons: ruleDecision.reasons,
            }),
          },
        })
        .catch(() => {});
    }

    // NOTE: The metadata heuristic score is used ONLY to pick the initial
    // workflow mode — it is deliberately NOT persisted to complexityScore.
    // That column now holds exclusively the code-grounded value the research
    // agent assesses after inspecting the repo (applyResearchAssessedComplexity);
    // the UI shows 複雑度"-" until then. Persisting the title/description
    // heuristic here made a weak a-priori guess look like a measured value
    // and fed model routing before research ever ran.
    await prisma.task.update({
      where: { id: createdTask.id },
      data: { workflowMode: recommendedMode },
    });
    logger.info(
      `[task-create-helpers] Auto-assigned workflow mode: ${recommendedMode} (heuristic score: ${analysis.complexityScore}, not persisted) for task ${createdTask.id}`,
    );
  } catch (err) {
    // NOTE: Complexity analysis failure should not block task creation
    logger.debug(
      { err },
      `[task-create-helpers] Complexity analysis failed for task ${createdTask.id}`,
    );
  }
}
