/**
 * Workflow Implementer Context
 *
 * Assembles the prompt context string for the implementer role (goal anchor,
 * memory, pitfalls, lessons, hypothesis ledger, CBR case, budgeted research /
 * verify feedback, plan, question, bug-fix protocol). Does not build contexts
 * for other roles.
 */
import { observeWorkflowStage } from './workflow-stage-timing';
import { readWorkflowFile } from './workflow-file-utils';
import { buildMemoryContext } from './workflow-memory-context';
import { snapshotSection } from './workflow-context-snapshot';
import { buildKnownPitfallsSection } from './workflow-pitfall-context';
import { buildFileSizeAwarenessSection } from './workflow-file-size-context';
import { buildIconPolicySection } from './workflow-icon-policy-context';
import { buildHypothesisContext } from './workflow-hypothesis-context';
import { buildCaseContext } from './workflow-case-context';
import { buildCriticLessonsSection } from './phase-critic';
import { buildCriticExhaustedFeedback } from './phase-critic/phase-critic-gate.context';
import { recordContextMetrics } from './workflow-context-metrics';
import { buildRepairRiskTacticSection } from './learning/repair-risk-tactic-section';
import { budgetSection, resolveBudgetMode } from './workflow-context-budget';
import { buildGoalAnchor } from './workflow-goal-anchor';
import type { ImplementerTexts } from './workflow-role-prompts';
import { liveProcessGuidance } from './live-process-guidance';
import { buildSelfCheckHoldSection } from './self-check/self-check-record';
import { buildEntryPointHoldSection } from './entry-point-check/entry-point-hold';
import { buildPlanQuestionBlockSection } from './plan-question-block-record';
import { buildConflictReentrySection } from './conflict-resolution/conflict-reentry';
import { withReviewViewpoints } from '../self-improvement/review-viewpoints';
import {
  buildDependencyChangeGuidance,
  buildPlanSection,
  buildPrismaOperationGuidance,
  buildTddProtocolSection,
} from './workflow-implementer-guidance';
import { PromptSections } from './resume-prompt/prompt-sections';
import { implementerBoundarySection } from './boundary-conditions-guidance';
import { implementerEntryPointSection } from './entry-point-guidance';
import { buildChosenMockSection } from './screen-mock/screen-mock-context';
import { buildReportBodySection } from './report-deliverable/report-body';
import { buildVisualDirectionSection } from './visual-direction/visual-direction-document';
import { buildVisualRulesSection } from './visual-direction/visual-rules-task';
import { buildCodeqlGuidanceSection } from './workflow-implementer-codeql-guidance';

export {
  buildDependencyChangeGuidance,
  buildPlanSection,
  buildPrismaOperationGuidance,
  buildTddProtocolSection,
};

/**
 * Build the implementer role's prompt context.
 *
 * @param taskId - Task id used to read prior artifacts and record metrics. / タスクID
 * @param task - Task title and description. / タスクのタイトルと説明
 * @param language - Output language. / 出力言語
 * @param mode - Resolved workflow mode. / 解決済みワークフローモード
 * @param taskInfo - Pre-built task-info block. / タスク情報ブロック
 * @param texts - Implementer prompt texts for the language. / implementer用テキスト
 * @param questionFormat - question.md format guidance block. / question.md フォーマット規約
 * @param styleRule - Report style rule block. / 文体ルールブロック
 * @param sections - Collects the parts for a resumed session. / 再開時に比べる部分の収集先
 * @returns Assembled implementer context string. / implementer用コンテキスト文字列
 */
export async function buildImplementerContext(
  taskId: number,
  task: { title: string; description: string | null },
  language: 'ja' | 'en',
  mode: 'lightweight' | 'standard' | 'comprehensive',
  taskInfo: string,
  texts: ImplementerTexts,
  questionFormat: string,
  styleRule: string,
  sections: PromptSections = new PromptSections(),
): Promise<string> {
  const plan = await readWorkflowFile(taskId, 'plan');
  const question = await readWorkflowFile(taskId, 'question');
  const research = await readWorkflowFile(taskId, 'research');
  // On a self-repair bounce, verify/CI failure feedback is written to
  // verify.md (not question.md) — read it so the implementer fixes it.
  const verifyFeedback = await readWorkflowFile(taskId, 'verify');
  // Goal anchor (R7): re-state the task's GOAL + acceptance criteria at the
  // very head of the implementer context. Long contexts drift off-goal —
  // every model degrades past ~100k tokens (arXiv:2505.02709) — and the
  // implementer's context is the largest (research + plan + memory +
  // bounce feedback). A compact anchor the agent is told to return to
  // counters that (ReflAct-style goal-state re-alignment, arXiv:2505.15182).
  const goalAnchor = await buildGoalAnchor(taskId, task, language);
  let ctx = sections.add('taskInfo', taskInfo);
  if (goalAnchor) ctx += sections.add('goalAnchor', `\n\n${goalAnchor}`);
  // Recall prior knowledge for the implementer too — known pitfalls and past
  // design decisions should steer the actual code changes, not just research.
  const memory = await observeWorkflowStage(taskId, 'context.buildMemoryContext', () =>
    snapshotSection(taskId, 'memory', () => buildMemoryContext(taskId, task, language)),
  );
  if (memory) {
    ctx += sections.add('memory', `\n\n${memory}`);
  }
  // Known pitfalls from the knowledge graph: gate rejections this task's
  // type/technologies have historically hit, with cause-specific advice.
  const pitfalls = await observeWorkflowStage(taskId, 'context.buildKnownPitfallsSection', () =>
    snapshotSection(taskId, 'pitfalls', () => buildKnownPitfallsSection(task, language)),
  );
  if (pitfalls) {
    ctx += sections.add('pitfalls', `\n\n${pitfalls}`);
  }
  // Cross-task learning loop: recurring adversarial diff-review rejections
  // (scope drift, missing planned files, acceptance-criteria misreads)
  // injected BEFORE coding so known bounce causes are prevented in-phase.
  const implementLessons = await observeWorkflowStage(
    taskId,
    'context.buildCriticLessonsSection',
    () =>
      snapshotSection(taskId, 'lessons', () => buildCriticLessonsSection('implement', language)),
  );
  if (implementLessons) {
    ctx += sections.add('lessons', `\n\n${implementLessons}`);
  }
  // Repair-risk tactics — see the researcher context for rationale.
  const implementRepairRisk = await buildRepairRiskTacticSection(
    taskId,
    task,
    'implement',
    language,
  );
  if (implementRepairRisk) {
    ctx += sections.add('repairRisk', `\n\n${implementRepairRisk}`);
  }
  // Hypothesis ledger: the implementer's concrete changes + test results are
  // prime evidence — surface open/proven hypotheses and how to record it.
  const hypothesis = await snapshotSection(taskId, 'hypothesis', () =>
    buildHypothesisContext(taskId, language),
  );
  if (hypothesis) {
    ctx += sections.add('hypothesis', `\n\n${hypothesis}`);
  }
  // CBR (R9): only when there is NO plan (lightweight) — with a plan the
  // planner already consumed the solved case, and re-injecting it here
  // would bloat the largest context and could conflict with the plan.
  const implementerCase = plan ? null : await buildCaseContext(taskId, task, language);
  if (implementerCase) {
    ctx += sections.add('case', `\n\n${implementerCase}`);
  }
  // Budget (enforce mode only): with a plan, research.md is redundant in
  // full (plan restates the needed facts) — clamp it; never clamp gate inputs.
  // research is only clamped when a plan exists (see condition below); verifyFeedback
  // has no such condition and is ALWAYS budget-wrapped (see feedbackBody below) because
  // it is prior-round self-repair prose, not a gate input — repeatedly re-bouncing the
  // same feedback verbatim across retries is the exact bloat this budget targets.
  const budgetMode = resolveBudgetMode();
  const researchBody =
    plan && research ? budgetSection(budgetMode, 'implementer.research', research) : research;
  if (research) {
    ctx += sections.add('research', `\n\n${texts.researchHeader}\n\n${researchBody}`);
  }
  // File-size awareness (task 600): current line counts of the plan's
  // over-limit files, measured BEFORE coding — CI-only discovery came too late.
  const fileSizeAwareness = plan ? buildFileSizeAwarenessSection(plan, language) : '';
  if (fileSizeAwareness) {
    ctx += sections.add('fileSize', `\n\n${fileSizeAwareness}`);
  }
  // ICON_POLICY.md is not @-imported by CLAUDE.md any more; point at it only for icon work.
  const iconPolicy = buildIconPolicySection(plan, research, language);
  if (iconPolicy) {
    ctx += sections.add('iconPolicy', `\n\n${iconPolicy}`);
  }
  const chosenMock = await buildChosenMockSection(taskId, 'implementer', language); // 1914
  if (chosenMock) ctx += sections.add('chosenMock', `\n\n${chosenMock}`);
  const visual = await buildVisualDirectionSection(taskId, 'implementer', language); // 2061
  if (visual) ctx += sections.add('visualDirection', `\n\n${visual}`);
  const rules = await buildVisualRulesSection(taskId, task.title, 'implementer', language); // 2064
  if (rules) ctx += sections.add('visualRules', `\n\n${rules}`);
  const codeql = await buildCodeqlGuidanceSection(taskId, language);
  if (codeql) ctx += sections.add('codeqlGuidance', `\n\n${codeql}`);
  if (plan) {
    ctx += sections.add('plan', buildPlanSection(texts.planHeader, plan, language));
  }
  // Task 2308: plan issues the critic let through at its retry limit.
  const unresolved = await buildCriticExhaustedFeedback(taskId, 'plan', language);
  if (unresolved) ctx += sections.add('criticExhausted', `\n\n${unresolved}`);
  // NOTE: Added even without a plan or table — the "no table" notice tells the
  // implementer to list the boundaries itself instead of skipping them.
  ctx += sections.add('boundary', `\n\n${implementerBoundarySection(plan, language)}`);
  ctx += sections.add('entryPoint', `\n\n${implementerEntryPointSection(plan, language)}`);
  if (question) {
    ctx += sections.add('question', `\n\n${texts.reviewHeader}\n\n${question}`);
  }
  const report = await buildReportBodySection(taskId, language);
  if (report) ctx += sections.add('reportBody', `\n\n${report}`);
  const feedbackBody = verifyFeedback
    ? budgetSection(budgetMode, 'implementer.verifyFeedback', verifyFeedback)
    : verifyFeedback;
  if (feedbackBody) {
    const header =
      language === 'ja'
        ? '# 検証 / CI からの差し戻し（前回の失敗 — 必ず対応すること）'
        : '# Verification / CI feedback (previous failure — must address)';
    const chunk = `\n\n${header}\n\n${feedbackBody}`;
    ctx += sections.add('verifyFeedback', chunk, { policy: 'always' });
  }
  const hold = await buildSelfCheckHoldSection(taskId, language).catch(() => ''); // 1583: why the last self-check was held
  if (hold) ctx += sections.add('selfCheckHold', `\n\n${hold}`, { policy: 'always' });
  const entryHold = await buildEntryPointHoldSection(taskId, language); // 1902: rows sent back
  if (entryHold) ctx += sections.add('entryPointHold', `\n\n${entryHold}`, { policy: 'always' });
  const questionBlock = await buildPlanQuestionBlockSection(taskId, language); // 1596: stop at the question limit
  ctx += sections.add('planQuestionBlock', questionBlock, { policy: 'always' });
  // Task 1897: a retry after a base-sync conflict must start by resolving it.
  const conflict = await buildConflictReentrySection(taskId, language);
  if (conflict) ctx += sections.add('conflictReentry', `\n\n${conflict}`, { policy: 'always' });
  const implementerLead = plan ? texts.leadWithPlan : texts.leadNoPlan;
  // Task 1586: past findings related to the change scope, rebuilt on every dispatch.
  const scoped = { plan, research };
  const constraints = await withReviewViewpoints(taskId, texts.constraints, scoped, language);
  ctx += `\n\n${implementerLead}\n\n${sections.add('constraints', constraints)}`;
  ctx += `\n\n${questionFormat}\n\n${styleRule}`;
  const tddSection = await buildTddProtocolSection(
    `${task.title}\n${task.description ?? ''}`,
    language,
  );
  if (tddSection) {
    ctx += tddSection;
  }
  ctx += buildDependencyChangeGuidance(language);
  ctx += buildPrismaOperationGuidance(language);
  ctx += `\n\n${liveProcessGuidance('implementer', language)}`;
  // research / verifyFeedback are budget-eligible: record BOTH the pre-budget
  // (raw) and injected (budgeted) size so the slimming effect is measurable
  // and the oversized-section culprit stays identifiable even in `log` mode.
  // prettier-ignore
  void recordContextMetrics(taskId, 'implementer', mode, { taskInfo, goalAnchor, memory, pitfalls, lessons: implementLessons, repairRisk: implementRepairRisk, hypothesis, case: implementerCase, research: { raw: research, budgeted: researchBody }, fileSizeAwareness, plan, question, verifyFeedback: { raw: verifyFeedback, budgeted: feedbackBody }, styleRule });
  return ctx;
}
