/**
 * Workflow Planner Context
 *
 * Assembles the prompt context string for the planner role (critic feedback/
 * lessons, memory, rejected plans, CBR case, playbook, research.md, subtask
 * split directive). Does not build contexts for other roles.
 */
import { plannerInterleavingGuidance } from './planner-interleaving-guidance';
import { buildReportBodySection } from './report-deliverable/report-body';
import { plannerBoundaryGuidance } from './boundary-conditions-guidance';
import { plannerEntryPointGuidance } from './entry-point-guidance';
import { plannerRedEvidenceGuidance } from './red-evidence-guidance';
import { plannerTestFileReferenceGuidance } from './test-file-reference-guidance';
import { liveProcessGuidance } from './live-process-guidance';
import { observeWorkflowStage } from './workflow-stage-timing';
import { readWorkflowFile } from './workflow-file-utils';
import { buildMemoryContext } from './workflow-memory-context';
import { snapshotSection } from './workflow-context-snapshot';
import { buildRejectedPlanContext } from './workflow-rejected-plan-context';
import { buildPlanRevisionContext } from './workflow-plan-revision-context';
import { buildOperatorDecisionSection } from './plan-decision/operator-decisions';
import { buildChosenMockSection } from './screen-mock/screen-mock-context';
import { buildPlanBreadthContext } from './plan-breadth/plan-breadth-records';
import { buildCaseContext } from './workflow-case-context';
import { buildPlaybookContext } from '../memory/playbook/playbook-inject';
import { buildCriticFeedback, buildCriticLessonsSection } from './phase-critic';
import { buildCriticExhaustedFeedback } from './phase-critic/phase-critic-gate.context';
import { buildSubtaskSplitDirective } from './subtask-split-policy';
import { recordContextMetrics } from './workflow-context-metrics';
import { buildRepairRiskTacticSection } from './learning/repair-risk-tactic-section';
import type { PlannerTexts } from './workflow-role-prompts';
import { prisma } from '../../config/database';
import { buildRequirementReplanContext } from './requirement-replan-context';
import { buildReviewReplanContext } from './workflow-review-replan-context';
import { buildGatePrecisionContext } from './workflow-gate-precision-context';
import { buildTaskFitAnswerContext, type TaskFitQuestionDb } from './task-fit/task-fit-apply';
import {
  buildTaskFitSplitContext,
  type TaskFitSplitContextDb,
} from './task-fit/auto-split/task-fit-split-context';

/**
 * Build the planner role's prompt context.
 *
 * @param taskId - Task id used to read prior artifacts and record metrics. / タスクID
 * @param task - Task title and description. / タスクのタイトルと説明
 * @param language - Output language. / 出力言語
 * @param mode - Resolved workflow mode (metrics recording only). / 解決済みワークフローモード
 * @param taskInfo - Pre-built task-info block. / タスク情報ブロック
 * @param texts - Planner prompt texts for the language. / planner用テキスト
 * @param questionFormat - question.md format guidance block. / question.md フォーマット規約
 * @param styleRule - Report style rule block. / 文体ルールブロック
 * @returns Assembled planner context string. / planner用コンテキスト文字列
 */
export async function buildPlannerContext(
  taskId: number,
  task: { title: string; description: string | null },
  language: 'ja' | 'en',
  mode: 'lightweight' | 'standard' | 'comprehensive',
  taskInfo: string,
  texts: PlannerTexts,
  questionFormat: string,
  styleRule: string,
): Promise<string> {
  const research = await readWorkflowFile(taskId, 'research');
  let ctx = taskInfo;
  const requirementReplan = await buildRequirementReplanContext(prisma, taskId, language);
  if (requirementReplan) ctx += `\n\n${requirementReplan}`;
  // A diff review found the requirement/plan itself defective and sent the
  // task back here instead of to the implementer (routing2a-fix1 item 4).
  const reviewReplan = await buildReviewReplanContext(taskId, language);
  if (reviewReplan) ctx += `\n\n${reviewReplan}`;

  // The person's answer on size and undecided design (#1573).
  const taskFitAnswer = await buildTaskFitAnswerContext(
    prisma as unknown as TaskFitQuestionDb,
    taskId,
    language,
    () => readWorkflowFile(taskId, 'question'),
  );
  if (taskFitAnswer) ctx += `\n\n${taskFitAnswer}`;
  // What an automatic split by purpose kept here and moved out (#1614):
  // research.md still lists every purpose's files.
  const taskFitSplit = await buildTaskFitSplitContext(
    prisma as unknown as TaskFitSplitContextDb,
    taskId,
    language,
  );
  if (taskFitSplit) ctx += `\n\n${taskFitSplit}`;

  // A human asked for a targeted change to THIS plan. Leads the context: it is
  // a direct instruction about the document being written, so it outranks the
  // critic bounce and the cross-task lessons below, both of which are advice.
  // Carries the current plan with it so the planner revises rather than
  // re-derives — nothing else in this context includes plan.md.
  const planRevision = await buildPlanRevisionContext(
    taskId,
    await readWorkflowFile(taskId, 'plan'),
    language,
  );
  if (planRevision) {
    ctx += `

${planRevision}`;
  }
  // NOTE: Independent of the plan row, so it survives a critic bounce that deleted
  // plan.md (which drops the revision section above).
  const decisions = await buildOperatorDecisionSection(taskId, language);
  if (decisions)
    ctx += `

${decisions}`;
  // The mock the person chose must reach the plan's completion criteria (task 1914).
  const chosenMock = await buildChosenMockSection(taskId, 'planner', language);
  if (chosenMock) ctx += `\n\n${chosenMock}`;
  // The previous plan declared too many files (task 1679).
  const breadth = await buildPlanBreadthContext(taskId, language);
  if (breadth) ctx += `\n\n${breadth}`;
  // On a critic-gate bounce, lead with the issues the prior plan missed.
  const planCritic = await buildCriticFeedback(taskId, 'plan', language);
  if (planCritic) {
    ctx += `\n\n${planCritic}`;
  }
  // Research-stage issues the critic never saw fixed (retry budget spent); separate
  // heading so they are not read as this plan's own critic feedback (task 2187).
  const researchExhausted = await buildCriticExhaustedFeedback(taskId, 'research', language);
  if (researchExhausted) ctx += `\n\n${researchExhausted}`;
  // Cross-task learning loop — see the researcher case for rationale.
  const planLessons = await observeWorkflowStage(taskId, 'context.buildCriticLessonsSection', () =>
    snapshotSection(taskId, 'lessons', () => buildCriticLessonsSection('plan', language)),
  );
  if (planLessons) {
    ctx += `\n\n${planLessons}`;
  }
  // Repair-risk tactics — see the researcher context for rationale.
  const planRepairRisk = await snapshotSection(taskId, 'repairRisk', () =>
    buildRepairRiskTacticSection(taskId, task, 'plan', language),
  );
  if (planRepairRisk) {
    ctx += `\n\n${planRepairRisk}`;
  }
  // Recall prior knowledge for the planner too — recorded design decisions
  // and blocked-task lessons should shape the plan, not be re-discovered
  // (or re-violated) at implementation time. Previously only researcher and
  // implementer received memory, so the planner re-decided settled points.
  const plannerMemory = await observeWorkflowStage(taskId, 'context.buildMemoryContext', () =>
    snapshotSection(taskId, 'memory', () => buildMemoryContext(taskId, task, language)),
  );
  if (plannerMemory) {
    ctx += `\n\n${plannerMemory}`;
  }
  // Recall human rejections of prior plans in this theme so the new plan
  // addresses them instead of repeating a turned-down design.
  const rejected = await buildRejectedPlanContext(taskId, language);
  if (rejected) {
    ctx += `\n\n${rejected}`;
  }
  // Gate-precision calibration: disputes in this theme that implementation
  // retries alone did not resolve — a caution against ambiguous acceptance
  // criteria, not just a lesson about implementation quality.
  const gatePrecision = await buildGatePrecisionContext(taskId, language);
  if (gatePrecision) {
    ctx += `\n\n${gatePrecision}`;
  }
  // CBR (R9): the nearest SOLVED similar task's plan-that-worked — concrete
  // file layout / step ordering to adapt, stronger than abstract lessons.
  const plannerCase = await observeWorkflowStage(taskId, 'context.buildCaseContext', () =>
    snapshotSection(taskId, 'case', () => buildCaseContext(taskId, task, language)),
  );
  if (plannerCase) {
    ctx += `\n\n${plannerCase}`;
  }
  // Playbook: distilled procedure from same-shape completed tasks (at most
  // one, freshness-verified) — complements the single raw CBR case above.
  const plannerPlaybook = await observeWorkflowStage(taskId, 'context.buildPlaybookContext', () =>
    buildPlaybookContext(taskId, task, language),
  );
  if (plannerPlaybook) {
    ctx += `\n\n${plannerPlaybook}`;
  }
  const report = await buildReportBodySection(taskId, language);
  if (report) ctx += `\n\n${report}`;
  if (research) {
    ctx += `\n\n${texts.researchHeader}\n\n${research}`;
  }
  // NOTE: The interleaving table follows the premortem it complements: the
  // premortem names the 3 likeliest failures, the table every check-then-act
  // step on shared state (tasks 1519/1521 bounced one interleaving per round).
  ctx += `\n\n${texts.instruction}\n\n${texts.premortem}\n\n${plannerInterleavingGuidance(language)}\n\n${plannerBoundaryGuidance(language)}\n\n${plannerEntryPointGuidance(language)}\n\n${plannerRedEvidenceGuidance(language)}\n\n${liveProcessGuidance('planner', language)}\n\n${texts.selfContainment}\n\n${questionFormat}`;
  // A ranged test-file citation stops the self-check (tasks 1946, 1993, 1996).
  ctx += `\n\n${plannerTestFileReferenceGuidance(language)}`;
  // Align the planner with the subtask-split flag: '' when splitting is
  // enabled (CLAUDE.md Step 2.5 applies as-is), an explicit prohibition
  // when disabled (task 545 incident) — never concatenate the empty string.
  const splitDirective = buildSubtaskSplitDirective(language);
  if (splitDirective) {
    ctx += `\n\n${splitDirective}`;
  }
  ctx += `\n\n${styleRule}`;
  // prettier-ignore
  void recordContextMetrics(taskId, 'planner', mode, { taskInfo, critic: planCritic, lessons: planLessons, repairRisk: planRepairRisk, memory: plannerMemory, rejected, gatePrecision, case: plannerCase, playbook: plannerPlaybook, research, styleRule });
  return ctx;
}
