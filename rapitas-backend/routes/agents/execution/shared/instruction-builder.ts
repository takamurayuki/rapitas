/**
 * execution/instruction-builder
 *
 * Builds the full instruction string sent to the agent worker by combining
 * the task description, an optional optimized prompt, attachment metadata,
 * and a previously computed task analysis result.
 */

import { join } from 'path';
import { prisma } from '../../../../config/database';
import { createLogger } from '../../../../config/logger';
import { fromJsonString } from '../../../../utils/database/db-helpers';
import { buildOutputLanguageSection } from './instruction-language';
import { buildWorkflowDisabledSection } from './instruction-workflow-disabled';
import {
  buildLightweightWorkflow,
  buildPlanningWorkflow,
  buildReuseSection,
} from './instruction-workflow-planning';

const UPLOAD_DIR = process.env.UPLOAD_DIR || 'uploads';
const log = createLogger('routes:agent-execution:instruction-builder');

/** Structured analysis output produced by a prior analysis agent action. */
export interface AnalysisInfo {
  summary: string;
  complexity: 'simple' | 'medium' | 'complex';
  estimatedTotalHours: number;
  subtasks: Array<{
    title: string;
    description: string;
    estimatedHours: number;
    priority: 'low' | 'medium' | 'high' | 'urgent';
    order: number;
    dependencies?: number[];
  }>;
  reasoning: string;
  tips?: string[];
}

/** Attachment descriptor passed in the execute request body. */
export interface AttachmentDescriptor {
  id: number;
  title: string;
  type: string;
  fileName?: string;
  filePath?: string;
  mimeType?: string;
  description?: string;
}

/** Structured task spec injected into the agent prompt with emphasis. */
export interface TaskSpec {
  goals?: string[];
  constraints?: string[];
  acceptanceCriteria?: string[];
}

/**
 * Builds an emphasized spec section (goals=必達 / constraints=⚠️違反不可 /
 * acceptance=✅) for the agent prompt, or '' when no spec items exist.
 *
 * @param spec - Structured task spec / 構造化タスク仕様
 * @returns Markdown section string (leading blank lines included) / マークダウンセクション
 */
function buildSpecSection(spec?: TaskSpec): string {
  const goals = spec?.goals ?? [];
  const constraints = spec?.constraints ?? [];
  const acceptance = spec?.acceptanceCriteria ?? [];
  if (goals.length === 0 && constraints.length === 0 && acceptance.length === 0) return '';

  const lines: string[] = ['\n\n## タスク仕様（必達）'];
  if (goals.length > 0) {
    lines.push('### 達成すべきゴール');
    goals.forEach((g, i) => lines.push(`${i + 1}. ${g}`));
  }
  if (constraints.length > 0) {
    lines.push('### 制約条件（違反不可）');
    constraints.forEach((c) => lines.push(`- ⚠️ ${c}`));
  }
  if (acceptance.length > 0) {
    lines.push('### 受入基準（すべて満たすこと）');
    acceptance.forEach((a) => lines.push(`- ✅ ${a}`));
    lines.push('\nverify.md には各受入基準ごとの達成状況を必ず記録してください。');
  }
  return lines.join('\n');
}

/**
 * Builds the full instruction string for the agent worker.
 *
 * @param params.taskTitle - Task title / タスクタイトル
 * @param params.taskDescription - Task description / タスク説明
 * @param params.instruction - Additional user instruction / 追加指示
 * @param params.optimizedPrompt - Optional AI-optimized prompt / 最適化プロンプト
 * @param params.attachments - File attachments to reference / 添付ファイル一覧
 * @returns Full instruction string / エージェントへの完全指示文字列
 */
export function buildFullInstruction(params: {
  taskTitle: string;
  taskDescription?: string | null;
  instruction?: string;
  optimizedPrompt?: string;
  attachments?: AttachmentDescriptor[];
  /** Target working directory for implementation / 実装先の作業ディレクトリ */
  workingDirectory?: string;
  /** Task ID — needed by the workflow API curl examples / ワークフローAPI用のタスクID */
  taskId?: number;
  /** Whether the agent should follow the research → plan → approval workflow.
   *  Defaults to true so ad-hoc executions don't skip planning. */
  enforceWorkflow?: boolean;
  /** Structured spec (goals/constraints/acceptance) injected with emphasis. */
  taskSpec?: TaskSpec;
  /** A research.md already exists for this task (re-run) — reuse if still valid. */
  hasResearch?: boolean;
  /** A plan.md already exists for this task (re-run) — reuse if still valid. */
  hasPlan?: boolean;
  /**
   * Resolved workflow mode. In `lightweight` there is NO plan phase, so the
   * enforced workflow is research → implement (the agent must NOT create plan.md).
   */
  workflowMode?: 'lightweight' | 'standard' | 'comprehensive';
  /**
   * When true, this task has the multi-phase workflow disabled (globally or
   * per-task — see UserSettings.workflowDisabledGlobally / Task.workflowDisabled).
   * The agent implements directly in this single run with no research.md/plan.md
   * — safety gates (lint/test verification, adversarial diff review, completion
   * gate) still apply because it ends by saving verify.md through the normal
   * workflow API.
   */
  workflowDisabled?: boolean;
  /**
   * Pre-built 仮説台帳 (hypothesis ledger) context block — see
   * workflow-hypothesis-context.ts's buildHypothesisContext. Computed by the
   * caller (async DB reads) and spliced into the research.md instructions
   * below so hypotheses get filed from manually-executed tasks too, not only
   * from the auto-run orchestrator's per-phase dispatch.
   */
  hypothesisContext?: string;
  /** Output language for documents/reports (prompt-language-store); default ja. */
  language?: 'ja' | 'en';
}): string {
  const {
    taskTitle,
    taskDescription,
    instruction,
    optimizedPrompt,
    attachments,
    workingDirectory,
    taskId,
    enforceWorkflow = true,
    taskSpec,
    hasResearch = false,
    hasPlan = false,
    workflowMode = 'standard',
    workflowDisabled = false,
    hypothesisContext = '',
    language = 'ja',
  } = params;
  const hypothesisBlock = hypothesisContext ? `\n\n${hypothesisContext}` : '';

  let fullInstruction: string;
  if (optimizedPrompt) {
    fullInstruction = instruction
      ? `${optimizedPrompt}\n\nAdditional instructions:\n${instruction}`
      : optimizedPrompt;
  } else {
    fullInstruction = instruction
      ? `${taskDescription || taskTitle}\n\nAdditional instructions:\n${instruction}`
      : taskDescription || taskTitle;
  }

  fullInstruction += buildOutputLanguageSection(language);
  fullInstruction += buildSpecSection(taskSpec);

  // NOTE: Explicitly tell the agent where to work so it doesn't default to rapitas project.
  if (workingDirectory) {
    fullInstruction += `\n\n## 作業ディレクトリ (Working Directory)\n`;
    fullInstruction += `このタスクは以下のディレクトリで実行してください:\n`;
    fullInstruction += `**${workingDirectory}**\n\n`;
    fullInstruction += `重要: あなたのカレントディレクトリはこのディレクトリに設定されています。`;
    fullInstruction += `rapitasプロジェクト(C:\\Projects\\rapitas)のファイルを変更しないでください。`;
    fullInstruction += `すべてのファイル操作は上記ディレクトリ内で行ってください。\n`;
  }

  // Reuse already-saved planning artifacts instead of blindly regenerating
  // them. On a re-run, research.md / plan.md often already exist and are still
  // valid, so rewriting them wastes time and tokens. Instruct the agent to READ
  // and EVALUATE the existing content first, and only update what is inadequate.
  // This task-specific override takes precedence over CLAUDE.md's "create these
  // files" guidance, and applies whether or not the workflow gate is enforced.
  if (taskId !== undefined && (hasResearch || hasPlan)) {
    fullInstruction += buildReuseSection(taskId, hasResearch, hasPlan);
  }

  // NOTE: Workflow-disabled tasks skip research.md/plan.md entirely — the
  // agent implements directly in this one run. Safety gates are NOT skipped:
  // execute-setup.ts fast-forwards workflowStatus to 'plan_approved' before
  // this run starts, so a verify.md PUT is accepted by
  // ALLOWED_FILE_TYPES_BY_STATUS and goes through the normal verify-save gate
  // chain (content validation, completion gate, adversarial diff review, PR
  // requirement) with zero code duplication.
  if (taskId !== undefined && workflowDisabled) {
    fullInstruction += buildWorkflowDisabledSection(taskId);
  } else if (enforceWorkflow && taskId !== undefined && workflowMode === 'lightweight') {
    fullInstruction += buildLightweightWorkflow(taskId, hypothesisBlock);
  } else if (enforceWorkflow && taskId !== undefined) {
    fullInstruction += buildPlanningWorkflow(taskId, hypothesisBlock);
  }

  // NOTE: Instruct the agent to emit [IDEA] markers in its output whenever
  // it notices an improvement opportunity. These are detected by the log
  // processor and submitted to the IdeaBox in real-time.
  fullInstruction += `\n\n## アイデア記録ルール
実装中に以下のような気づきがあれば、ログに [IDEA] マーカー付きで出力してください:
- 設計上の問題や改善すべき点
- パフォーマンスのボトルネック
- ユーザー体験を損なう問題
- 未対処のエッジケースやバグ
形式: [IDEA] 具体的な改善内容（1行）
例: [IDEA] GET /tasks のN+1クエリを解消すればレスポンスが50%改善する
※ 実装作業を中断する必要はありません。気づいた時点でマーカーを出力してください。\n`;

  if (attachments && attachments.length > 0) {
    const attachmentInfo = attachments
      .map((a) => {
        let info = `- ${a.title} (${a.type})`;
        if (a.fileName) info += ` - File name: ${a.fileName}`;
        if (a.description) info += ` - Description: ${a.description}`;
        if (a.filePath) info += `\n  Path: ${join(UPLOAD_DIR, a.filePath)}`;
        return info;
      })
      .join('\n');
    fullInstruction += `\n\n## Attached Files\nThe following files are attached to this task. Please refer to them as needed:\n${attachmentInfo}`;
  }

  return fullInstruction;
}

/**
 * Fetches and parses the most recent successful analysis action for a config.
 * Returns undefined if none exists or if parsing fails.
 *
 * @param configId - DeveloperModeConfig ID to search within / 設定ID
 * @returns Parsed AnalysisInfo or undefined / 解析済みAnalysisInfoまたはundefined
 */
export async function fetchAnalysisInfo(configId: number): Promise<AnalysisInfo | undefined> {
  try {
    const latestAnalysisAction = await prisma.agentAction.findFirst({
      where: {
        session: { configId },
        actionType: 'analysis',
        status: 'success',
      },
      // Secondary `id` key breaks ties on identical createdAt timestamps —
      // this feeds the analysis info baked into the next instruction/prompt.
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });

    if (!latestAnalysisAction?.output) return undefined;

    try {
      const analysisOutput = fromJsonString<Record<string, unknown>>(latestAnalysisAction.output);
      if (!analysisOutput?.summary || !analysisOutput?.suggestedSubtasks) return undefined;

      return {
        summary: analysisOutput.summary as string,
        complexity: (analysisOutput.complexity as 'simple' | 'medium' | 'complex') || 'medium',
        estimatedTotalHours: (analysisOutput.estimatedTotalHours as number) || 0,
        subtasks: (
          (analysisOutput.suggestedSubtasks as Array<{
            title: string;
            description?: string;
            estimatedHours?: number;
            priority?: string;
            order?: number;
            dependencies?: number[];
          }>) || []
        ).map((st) => ({
          title: st.title,
          description: st.description || '',
          estimatedHours: st.estimatedHours || 0,
          priority: (st.priority as 'low' | 'medium' | 'high' | 'urgent') || 'medium',
          order: st.order || 0,
          dependencies: st.dependencies,
        })),
        reasoning: (analysisOutput.reasoning as string) || '',
        tips: analysisOutput.tips as string[] | undefined,
      };
    } catch (e) {
      log.error({ err: e }, `[instruction-builder] Failed to parse analysis result`);
      return undefined;
    }
  } catch (dbError) {
    log.error({ err: dbError }, `[instruction-builder] Failed to fetch analysis action`);
    return undefined;
  }
}
