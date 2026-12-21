/**
 * Workflow Researcher Context
 *
 * Assembles the prompt context string for the researcher role (memory,
 * hypothesis ledger, critic feedback/lessons, mode directive, playbook).
 * Does not build contexts for other roles.
 */
import { observeWorkflowStage } from './workflow-stage-timing';
import { buildMemoryContext } from './workflow-memory-context';
import { snapshotSection } from './workflow-context-snapshot';
import { buildHypothesisContext } from './workflow-hypothesis-context';
import { buildPlaybookContext } from '../memory/playbook/playbook-inject';
import { buildReportBodySection } from './report-deliverable/report-body';
import { buildCriticFeedback, buildCriticLessonsSection } from './phase-critic';
import { recordContextMetrics } from './workflow-context-metrics';
import { buildRepairRiskTacticSection } from './learning/repair-risk-tactic-section';
import { researchModeDirective } from './workflow-mode-directives';
import { TASK_FIT_INSTRUCTION } from './task-fit/task-fit';
import { buildCriticExhaustedFeedback } from './phase-critic/phase-critic-gate.context';
import type { ResearcherTexts } from './workflow-role-prompts';

/** Mandatory per-criterion fulfilment table, shown only when the task has explicit criteria. */
const CRITERIA_TABLE_DIRECTIVE = {
  ja: '# 受入条件の充足表（必須）\n保存前に、`## 完了条件の点検` へ受入条件ごとの表（条件番号 / 根拠の file:行 / 判定）を書くこと。表が無い保存は未完了とみなす。前回の批評で落ちた観点があれば、その条件の行で対応を示す。',
  en: "# Acceptance-criteria fulfilment table (required)\nBefore saving, write a per-criterion table (criterion no. / evidence file:line / verdict) under `## 完了条件の点検`. A save without the table counts as incomplete. Show how any point a previous critic rejected is handled in that criterion's row.",
} as const;

/**
 * Build the researcher role's prompt context.
 *
 * @param taskId - Task id used to read prior artifacts and record metrics. / タスクID
 * @param task - Task title and description. / タスクのタイトルと説明
 * @param language - Output language. / 出力言語
 * @param mode - Resolved workflow mode. / 解決済みワークフローモード
 * @param taskInfo - Pre-built task-info block. / タスク情報ブロック
 * @param texts - Researcher prompt texts for the language. / researcher用テキスト
 * @param questionFormat - question.md format guidance block. / question.md フォーマット規約
 * @param styleRule - Report style rule block. / 文体ルールブロック
 * @returns Assembled researcher context string. / researcher用コンテキスト文字列
 */
export async function buildResearcherContext(
  taskId: number,
  task: { title: string; description: string | null },
  language: 'ja' | 'en',
  mode: 'lightweight' | 'standard' | 'comprehensive',
  taskInfo: string,
  texts: ResearcherTexts,
  questionFormat: string,
  styleRule: string,
): Promise<string> {
  // Inject prior knowledge so research starts from what we already learned
  // (similar tasks, past concerns, lessons) instead of a blank slate.
  const memory = await observeWorkflowStage(taskId, 'context.buildMemoryContext', () =>
    snapshotSection(taskId, 'memory', () => buildMemoryContext(taskId, task, language)),
  );
  const memoryBlock = memory ? `\n\n${memory}` : '';
  // Hypothesis ledger: surface open conjectures to test + proven findings, and
  // tell the researcher to record evidence / file new hypotheses as it learns.
  const hypothesis = await snapshotSection(taskId, 'hypothesis', () =>
    buildHypothesisContext(taskId, language),
  );
  const hypothesisBlock = hypothesis ? `\n\n${hypothesis}` : '';
  // On a critic-gate bounce, lead with the issues the prior research missed.
  const critic = await buildCriticFeedback(taskId, 'research', language);
  // NOTE: The gate lets research through once its retry budget is spent, so those
  // reasons get their own heading instead of being dropped (task 2187).
  const exhausted = await buildCriticExhaustedFeedback(taskId, 'research', language);
  const hasCriteria = /## 明示された受入条件|## Explicit acceptance criteria/.test(taskInfo);
  const criteriaTable = hasCriteria ? `\n\n${CRITERIA_TABLE_DIRECTIVE[language]}` : '';
  const criticBlock = `${critic ? `\n\n${critic}` : ''}${exhausted ? `\n\n${exhausted}` : ''}${criteriaTable}`;
  // Cross-task learning loop: recurring critic findings from PAST tasks,
  // injected BEFORE generation so known misses are prevented instead of
  // bounced (the gate stays for novel misses).
  const lessons = await observeWorkflowStage(taskId, 'context.buildCriticLessonsSection', () =>
    snapshotSection(taskId, 'lessons', () => buildCriticLessonsSection('research', language)),
  );
  const lessonsBlock = lessons ? `\n\n${lessons}` : '';
  // Repair-risk tactics: only when this task's complexity × input length ×
  // phase cell has historically bounced — task-specific, unlike the lessons.
  const repairRisk = await snapshotSection(taskId, 'repairRisk', () =>
    buildRepairRiskTacticSection(taskId, task, 'research', language),
  );
  const repairRiskBlock = repairRisk ? `\n\n${repairRisk}` : '';
  // Mode-aware framing: in lightweight mode NO plan phase follows, so research
  // must be implementation-ready; in plan modes research can defer detailed
  // steps to the planner. Without this, research.md was always written
  // assuming a plan would follow — wrong for lightweight tasks.
  const modeBlock = `\n\n${researchModeDirective(mode, language)}`;
  // Playbook: at most ONE freshness-verified procedure doc distilled from
  // past same-shape completed tasks — research starts from experience.
  const playbook = await observeWorkflowStage(taskId, 'context.buildPlaybookContext', () =>
    buildPlaybookContext(taskId, task, language),
  );
  const playbookBlock = playbook ? `\n\n${playbook}` : '';
  const report = await buildReportBodySection(taskId, language);
  const reportBlock = report ? `\n\n${report}` : '';
  // prettier-ignore
  void recordContextMetrics(taskId, 'researcher', mode, { taskInfo, critic: criticBlock, lessons: lessonsBlock, repairRisk: repairRiskBlock, mode: modeBlock, memory: memoryBlock, playbook: playbookBlock, hypothesis: hypothesisBlock, styleRule });
  return `${taskInfo}${criticBlock}${lessonsBlock}${repairRiskBlock}${modeBlock}${memoryBlock}${playbookBlock}${hypothesisBlock}${reportBlock}\n\n${texts.instruction}\n\n${texts.premiseAudit}\n\n${texts.items}\n\n${TASK_FIT_INSTRUCTION[language]}\n\n${texts.output}\n\n${questionFormat}\n\n${styleRule}`;
}
