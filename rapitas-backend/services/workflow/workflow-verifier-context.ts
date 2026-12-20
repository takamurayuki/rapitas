/**
 * Workflow Verifier Context
 *
 * Assembles the prompt context string shared by the verifier and auto_verifier
 * roles (memory, lessons, hypothesis ledger, plan, worktree diff, measured
 * GROUND TRUTH verification). Does not build contexts for other roles.
 */
import { observeWorkflowStage } from './workflow-stage-timing';
import { prisma } from '../../config/database';
import { readWorkflowFile } from './workflow-file-utils';
import { buildMemoryContext } from './workflow-memory-context';
import { snapshotSection } from './workflow-context-snapshot';
import { buildHypothesisContext } from './workflow-hypothesis-context';
import { buildCriticLessonsSection } from './phase-critic';
import { buildGatePrecisionContext } from './workflow-gate-precision-context';
import { resolvePreferredBaseBranch } from '../task/task-resolver';
import { recordContextMetrics } from './workflow-context-metrics';
import { buildRepairRiskTacticSection } from './learning/repair-risk-tactic-section';
import type { VerifierTexts } from './workflow-role-prompts';
import { buildVerifyRoundContext } from './verify-round';
import { withInterleavingCheck } from './planner-interleaving-guidance';
import { withBoundaryCheck } from './boundary-conditions-guidance';
import { withEntryPointCheck } from './entry-point-guidance';
import { verifierRedEvidenceGuidance } from './red-evidence-guidance';
import { liveProcessGuidance } from './live-process-guidance';
import { loadCiRepairJudgeSection } from './ci-repair-round/judge-section';
import { buildGroundTruthBlock } from './verifier-ground-truth';
import { buildChosenMockSection } from './screen-mock/screen-mock-context';
import { buildReportBodySection } from './report-deliverable/report-body';
import { buildFiledTasksSection } from './filed-tasks-verifier-section';
import { buildVisualDirectionSection } from './visual-direction/visual-direction-document';
import { buildVisualRulesSection } from './visual-direction/visual-rules-task';
import { claimTemplateGapSection } from './verifier-claim-template-section';
import { PromptSections } from './resume-prompt/prompt-sections';
import { buildDiffSubstitute } from './resume-prompt/resume-prompt-body';

// NOTE: auto_verifier shares the verifier context — both must emit the validator-required
// headings, AND both must be measured: recordContextMetrics below is called with the
// dynamic `role` param (not a literal 'verifier'), so this shared builder runs once
// per buildRoleContext call regardless of which of the two role strings triggered it.

/**
 * Build the verifier / auto_verifier role's prompt context.
 *
 * @param taskId - Task id used to read prior artifacts and record metrics. / タスクID
 * @param role - Which of the two verifier roles is executing. / 実行中のロール
 * @param task - Task title and description. / タスクのタイトルと説明
 * @param language - Output language. / 出力言語
 * @param mode - Resolved workflow mode. / 解決済みワークフローモード
 * @param taskInfo - Pre-built task-info block. / タスク情報ブロック
 * @param texts - Verifier prompt texts for the language. / verifier用テキスト
 * @param styleRule - Report style rule block. / 文体ルールブロック
 * @param sections - Collects the parts for a resumed session. / 再開時に比べる部分の収集先
 * @returns Assembled verifier context string. / verifier用コンテキスト文字列
 */
export async function buildVerifierContext(
  taskId: number,
  role: 'verifier' | 'auto_verifier',
  task: { title: string; description: string | null },
  language: 'ja' | 'en',
  mode: 'lightweight' | 'standard' | 'comprehensive',
  taskInfo: string,
  texts: VerifierTexts,
  styleRule: string,
  sections: PromptSections = new PromptSections(),
): Promise<string> {
  const plan = await readWorkflowFile(taskId, 'plan');
  let ctx = `${sections.add('taskInfo', taskInfo)}

## Verification and publication evidence
Report technical verification and downstream publication (push, CI, merge) separately. An unattempted publication step is pending, not a failed test and not completed. Use a pending marker for it; never claim 100% or M/M completion when the same checklist contains unfinished items. Include unfinished items in the denominator, or explicitly label a separate implementation-only count.
For each CI result, record the commit SHA it tested. A failure on an older commit is historical evidence, not the current commit's result; query the current PR head and checks. Unknown or pending checks remain unverified. Actual failing tests/checks must remain failures. A passing technical report does not authorize task completion before all required publication gates succeed.
Preserve command exit codes before formatting output: piping a command into tail and reading $? reports tail's status. Save the original command status and full output; do not claim success from the pipe's status.`;
  // Task 1599: in a CI-repair round, name the one head SHA whose CI may be judged.
  const ciRepairJudge = await loadCiRepairJudgeSection(taskId).catch(() => '');
  if (ciRepairJudge) {
    ctx += sections.add('ciRepairJudge', `\n\n${ciRepairJudge}`, { policy: 'always' });
  }
  // Task 1622: name the follow-ups a grown plan was carved out to, for verify.md.
  const carveOut = await import('./plan-growth/plan-carve-out')
    .then((m) => m.buildCarveOutVerifierSection(taskId, language))
    .catch(() => '');
  if (carveOut) ctx += sections.add('carveOut', `\n\n${carveOut}`);
  // Recall prior knowledge for the verifier too — failure lessons from
  // similar tasks tell it exactly which regressions to probe for.
  const verifierMemory = await observeWorkflowStage(taskId, 'context.buildMemoryContext', () =>
    snapshotSection(taskId, 'memory', () => buildMemoryContext(taskId, task, language)),
  );
  if (verifierMemory) {
    ctx += sections.add('memory', `\n\n${verifierMemory}`);
  }
  // Cross-task learning loop: recurring verify.md rejections (measured-vs-
  // claimed contradictions, output-discipline violations) injected BEFORE
  // the report is written — the largest single bounce bucket historically.
  const verifyLessons = await observeWorkflowStage(
    taskId,
    'context.buildCriticLessonsSection',
    () => snapshotSection(taskId, 'lessons', () => buildCriticLessonsSection('verify', language)),
  );
  if (verifyLessons) {
    ctx += sections.add('lessons', `\n\n${verifyLessons}`);
  }
  // Repair-risk tactics — see the researcher context for rationale.
  const verifyRepairRisk = await snapshotSection(taskId, 'repairRisk', () =>
    buildRepairRiskTacticSection(taskId, task, 'verify', language),
  );
  if (verifyRepairRisk) {
    ctx += sections.add('repairRisk', `\n\n${verifyRepairRisk}`);
  }
  // Hypothesis ledger: the verifier is the ONLY phase that explicitly JUDGES
  // whether each open hypothesis's prediction held — its `## 仮説評価` verdicts
  // graduate (成立→validated) / refute (不成立→rejected) them. Without this the
  // directive never reached the verifier and the ledger never graduated
  // anything (every entry stuck at 検証待ち). Surfaces the open hypotheses (with
  // ids) the verifier must evaluate.
  const hypothesis = await snapshotSection(taskId, 'hypothesis', () =>
    buildHypothesisContext(taskId, language),
  );
  if (hypothesis) {
    ctx += sections.add('hypothesis', `\n\n${hypothesis}`);
  }
  // Gate-precision calibration: before bouncing again on a criterion this
  // theme has repeatedly disputed, check whether the ambiguity is in the
  // requirement rather than the implementation.
  const gatePrecision = await buildGatePrecisionContext(taskId, language);
  if (gatePrecision) {
    ctx += sections.add('gatePrecision', `\n\n${gatePrecision}`);
  }
  // Carry-over, then the scenario table (round 1) or narrowed scope, plus the self-check (1583).
  const round = await buildVerifyRoundContext(taskId, language).catch(() => '');
  if (round) ctx += sections.add('round', `\n\n${round}`, { policy: 'always' });
  if (plan) {
    ctx += sections.add('plan', `\n\n${texts.planHeader}\n\n${plan}`);
  }
  const chosenMock = await buildChosenMockSection(taskId, 'verifier', language); // 1914
  if (chosenMock) ctx += sections.add('chosenMock', `\n\n${chosenMock}`);
  const visual = await buildVisualDirectionSection(taskId, 'verifier', language); // 2061
  if (visual) ctx += sections.add('visualDirection', `\n\n${visual}`);
  const rules = await buildVisualRulesSection(taskId, task.title, 'verifier', language); // 2064
  if (rules) ctx += sections.add('visualRules', `\n\n${rules}`);
  const report = await buildReportBodySection(taskId, language);
  if (report) ctx += sections.add('reportBody', `\n\n${report}`);
  const filed = await buildFiledTasksSection(taskId, language); // 2120
  if (filed) ctx += sections.add('filedTasks', `\n\n${filed}`);
  // Name the branch's changed files and how to diff them, so the verifier reviews
  // ACTUAL changes, using the agent's worktree and getDiff's merge-base. (The old `git diff HEAD~1` at
  // process.cwd() was wrong: it diffed the main checkout, not the worktree,
  // and assumed exactly one commit.) Only run when a worktree session exists
  // — diffing the live checkout (cwd) is both wrong and expensive (it would
  // run a full per-file diff over the whole rapitas repo).
  let diffBlock = '';
  let groundTruthBlock = '';
  const diffSession = await prisma.agentSession
    .findFirst({
      where: { config: { taskId }, worktreePath: { not: null } },
      // Secondary `id` key breaks ties on identical createdAt timestamps —
      // otherwise which session diff gets shown to the verifier could
      // vary across identical re-runs.
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { worktreePath: true },
    })
    .catch(() => null);
  if (diffSession?.worktreePath) {
    // The worktree's ACTUAL fork point, not a guess — see automated-verifier
    // .ts's diffBaseRef doc comment (task 506: a guess-only base can pull
    // unrelated pre-existing commits into "this task's diff", confusing both
    // the verifier's own review and the measured lint/typecheck gate below).
    // NOTE: theme.defaultBranch, not AgentExecutionConfig.targetBranch alone
    // (task 511: that table is empty for the autonomous pipeline).
    const preferredBaseBranchForContext = await resolvePreferredBaseBranch(taskId);
    // Identity of the diff the measurement below runs on, so the jury only
    // treats it as evidence about this exact diff (not a later one).
    let measuredDiffFingerprint: string | null = null;
    try {
      const { getDiff } =
        await import('../agents/orchestrator/git-operations/core/diff-structured');
      const records = await getDiff(
        diffSession.worktreePath,
        undefined,
        preferredBaseBranchForContext,
      ).catch(() => []);
      const { fingerprintDiff } = await import('../agents/verification/review-diff-fingerprint');
      measuredDiffFingerprint = fingerprintDiff(records);
      // NOTE: Task 2071 removed the pasted diff body: a verifier with tools re-reads it
      // on every tool call. Tool-less API verifiers get it in verifier-api-diff-section.ts.
      if (records.length > 0) {
        diffBlock = buildDiffSubstitute(records, preferredBaseBranchForContext, language, {
          withLineCounts: true,
        });
        const substitute = buildDiffSubstitute(records, preferredBaseBranchForContext, language);
        ctx += sections.add('diff', `\n\n${diffBlock}`, { policy: 'replace', substitute });
      }
    } catch {
      // Continue even if diff retrieval fails — verify.md can still be written.
    }

    // GROUND TRUTH: measured lint/typecheck/test result of the worktree (and,
    // when enabled, the machine-filled verify draft). See verifier-ground-truth.ts.
    groundTruthBlock = await buildGroundTruthBlock({
      taskId,
      task,
      language,
      worktreePath: diffSession.worktreePath,
      preferredBaseBranch: preferredBaseBranchForContext,
      diffFingerprint: measuredDiffFingerprint,
    });
    if (groundTruthBlock) {
      ctx += sections.add('groundTruth', `\n\n${groundTruthBlock}`, { policy: 'always' });
    }
  }
  // The claim block is required, so say why no template came with this context.
  if (!groundTruthBlock) {
    const kind = diffSession?.worktreePath ? 'measurement-failed' : 'no-worktree';
    const gap = claimTemplateGapSection(language, { kind });
    ctx += sections.add('claimTemplate', `\n\n${gap}`, { policy: 'always' });
  }
  // Lightweight workflow has no plan.md — verify against the task/research
  // requirements instead of a plan checklist that doesn't exist.
  let verifierInstruction = texts.instruction;
  if (!plan) {
    // NOTE: the machine-parsed heading text (チェックリスト消化状況 / Checklist
    // status) must survive in no-plan mode — only its CONTENT description
    // changes. Renaming it (the old 要件の充足状況 replacement) produced
    // verify.md files the section validator rejected on lightweight tasks.
    verifierInstruction = verifierInstruction
      .replace('上記の計画と実装結果を検証し', '上記の実装結果を検証し')
      .replace(
        '## チェックリスト消化状況 (plan.md の各項目に ✅/❌/➖)',
        '## チェックリスト消化状況 (計画なしタスク: タスク要件・調査内容に対する充足状況を ✅/❌ で記載)',
      )
      .replace(
        'Please verify the implementation plan and results above',
        'Please verify the implementation results above',
      )
      .replace(
        '## Checklist status (each plan item ✅/❌)',
        '## Checklist status (no plan: cover each task requirement with ✅/❌)',
      );
  }
  verifierInstruction = withInterleavingCheck(verifierInstruction, plan, language);
  verifierInstruction = withBoundaryCheck(verifierInstruction, plan, language);
  verifierInstruction = withEntryPointCheck(verifierInstruction, plan, language);
  // NOTE: Task 1521 bounced on "pre-fix run history unconfirmed" each round;
  // RED is judged on re-runnable evidence only (red-evidence-guidance.ts).
  verifierInstruction += `\n${verifierRedEvidenceGuidance(language)}`;
  verifierInstruction += `\n\n${liveProcessGuidance('verifier', language)}`;
  // NOTE: task 1731 — last, so no earlier CI instruction overrides it during a GitHub outage.
  const outageNotice = await import('./github-outage/verify-hold')
    .then((m) => m.buildOutageVerifierNotice(language))
    .catch(() => '');
  ctx += `\n\n${sections.add('instruction', verifierInstruction)}`;
  ctx += sections.add('outageNotice', outageNotice, { policy: 'always' });
  ctx += `\n\n${styleRule}`;
  // prettier-ignore
  void recordContextMetrics(taskId, role, mode, { taskInfo, memory: verifierMemory, lessons: verifyLessons, repairRisk: verifyRepairRisk, hypothesis, gatePrecision, plan, diff: diffBlock, groundTruth: groundTruthBlock, instruction: verifierInstruction + outageNotice, styleRule });
  return ctx;
}
