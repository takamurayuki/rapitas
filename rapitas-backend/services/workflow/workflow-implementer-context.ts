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
import { recordContextMetrics } from './workflow-context-metrics';
import { buildRepairRiskTacticSection } from './learning/repair-risk-tactic-section';
import { budgetSection, resolveBudgetMode } from './workflow-context-budget';
import { buildGoalAnchor } from './workflow-goal-anchor';
import type { ImplementerTexts } from './workflow-role-prompts';
import { liveProcessGuidance } from './live-process-guidance';
import { planIdentityLine } from './plan-identity';
import { buildSelfCheckHoldSection } from './self-check/self-check-record';
import { buildPlanQuestionBlockSection } from './plan-question-block-record';
import { withReviewViewpoints } from '../self-improvement/review-viewpoints';

/**
 * Builds the TDD protocol instruction block appended to the implementer
 * prompt, or `''` for tasks with no testable behavior. Required for all
 * substantive tasks (R? — full-project TDD adoption), not just bug fixes —
 * see `requiresTestsForTask`'s doc comment (automated-verifier.ts) for the
 * scope decision this mirrors. The verification gate enforces "a test file
 * changed" (coverage) AND, when one did, that it genuinely fails without this
 * diff's source changes (red-state check) — so tell the implementer the exact
 * protocol up front instead of bouncing it later. Bug fixes get a
 * defect-framed variant (looksLikeBugFixTask); everything else gets the
 * feature/acceptance-framed variant, since "reproduce the defect" makes no
 * sense for new behavior. Pure given its inputs (the dynamic import is
 * side-effect-free), so it's unit-testable without the rest of
 * buildImplementerContext's DB-backed dependencies.
 *
 * @param taskText - Task title + description. / タスクのタイトルと説明
 * @param language - Output language. / 出力言語
 * @returns The instruction block (leading blank line included), or ''. / 指示ブロック（先頭に空行を含む）または空文字
 */
export async function buildTddProtocolSection(
  taskText: string,
  language: 'ja' | 'en',
): Promise<string> {
  // Dynamic import avoids a workflow↔agents/verification import cycle (same
  // reason the pre-TDD-adoption bug-fix-only check used one here).
  const { looksLikeBugFixTask, looksLikeTrivialTask } =
    await import('../agents/verification/automated-verifier');
  if (looksLikeTrivialTask(taskText)) return '';
  if (looksLikeBugFixTask(taskText)) {
    return language === 'ja'
      ? '\n\n## バグ修正の必須手順（検証ゲートで強制されます）\n' +
          '1. 修正の**前に**、不具合を再現する失敗テストを書き、現状コードで失敗することを確認する（RED）。\n' +
          '2. 修正を実装し、そのテストが通ることを確認する（GREEN — fail→pass が完了の根拠）。\n' +
          '3. 検証ゲートは (a) 再現テストの追加・更新があること、(b) そのテストが本差分のソース変更なしでは実際に失敗すること、の両方を確認します。後付けで書いた「差分が無くても通る」テストは差し戻されます。\n' +
          '4. UI操作のみで再現するなどテスト化が本当に不可能な場合のみ、その理由を最終サマリに明記してください。'
      : '\n\n## Bug-fix protocol (enforced by the verification gate)\n' +
          '1. BEFORE fixing, write a failing test that reproduces the defect and confirm it fails on the current code (RED).\n' +
          '2. Implement the fix and confirm that test now passes (GREEN — the fail→pass transition is the completion evidence).\n' +
          "3. The gate checks BOTH that a reproducing/regression test was added or changed, AND that it genuinely fails without this diff's source changes. A test written after the fact that would pass regardless is bounced.\n" +
          '4. Only when a test is genuinely impossible (e.g. UI-interaction-only repro) state the reason in your final summary.';
  }
  return language === 'ja'
    ? '\n\n## TDDの必須手順（検証ゲートで強制されます）\n' +
        '1. 実装の**前に**、受入基準を満たすことを確認するテストを書き、現状コードで失敗することを確認する（RED）。\n' +
        '2. そのテストが通る最小限の実装を行う（GREEN — fail→pass が完了の根拠）。\n' +
        '3. 検証ゲートは (a) テストの追加・更新があること、(b) そのテストが本差分のソース変更なしでは実際に失敗すること、の両方を確認します。実装後にまとめて書いた「差分が無くても通る」テストは差し戻されます。\n' +
        '4. ドキュメントのみ・設定値のみ・依存バージョンのみの変更など、テスト化できる振る舞いが無い場合のみ、その理由を最終サマリに明記してください。'
    : '\n\n## TDD protocol (enforced by the verification gate)\n' +
        '1. BEFORE implementing, write a test that encodes the acceptance criteria and confirm it fails on the current code (RED).\n' +
        '2. Implement the minimal change that makes it pass (GREEN — the fail→pass transition is the completion evidence).\n' +
        "3. The gate checks BOTH that a test was added or changed, AND that it genuinely fails without this diff's source changes. A test written after the fact that would pass regardless is bounced.\n" +
        '4. Only when there is no testable behavior (docs-only, config-only, dependency-only) state the reason in your final summary.';
}

/**
 * Guidance for when the implementer discovers it needs a package that is not declared.
 *
 * Task 1215: the refusal said only "install is unnecessary", so an agent that really
 * needed @vitest/coverage-v8 retried as `sed package.json && pnpm install`, then `pnpm add`.
 *
 * @param language - Output language. / 出力言語
 * @returns Guidance block with leading blank line. / 先頭に空行を持つ案内ブロック
 */
export function buildDependencyChangeGuidance(language: 'ja' | 'en'): string {
  return language === 'ja'
    ? '\n\n## 新規依存が必要になった場合\n' +
        '- worktree の依存ツリーは共有リンクです。`pnpm install` / `pnpm add` / `npm i` / `yarn add` は形を変えても拒否されます。`package.json` を編集しても何もインストールされません。\n' +
        '- 既に入っているバイナリは `ls node_modules/.bin` で確認し `pnpm exec <tool>` で使ってください。\n' +
        '- 本当に未宣言のパッケージが要る場合は、パッケージ名・版・必要な理由を事実として最終サマリ（verify）に記録し、それが無くても可能な範囲を完了させてください。'
    : '\n\n## When a new dependency is needed\n' +
        '- The worktree dependency tree is a shared link. `pnpm install` / `pnpm add` / `npm i` / `yarn add` are rejected in any shape; editing `package.json` installs nothing.\n' +
        '- Check installed binaries with `ls node_modules/.bin` and run them via `pnpm exec <tool>`.\n' +
        '- If a genuinely undeclared package is required, record its name, version, and why it is needed as a plain fact in your final summary (verify), and complete everything that does not need it.';
}

/**
 * Guidance for when the pre-execution hook refuses a prisma operation.
 *
 * Task 1420: a chain was refused, but the incident log cut it at 200 chars, so which prisma
 * step it contained is unknown (presumed generate/db push/migrate). Task 1347 is a separate
 * case: it was refused for reading the generated client under the primary checkout.
 * Conditional wording keeps this from misleading tasks whose own tree allows these.
 *
 * @param language - Output language. / 出力言語
 * @returns Guidance block with leading blank line. / 先頭に空行を持つ案内ブロック
 */
export function buildPrismaOperationGuidance(language: 'ja' | 'en'): string {
  return language === 'ja'
    ? '\n\n## prisma 操作が拒否された場合\n' +
        '- 実行前フックが `prisma generate` / `prisma db push` / `prisma migrate`（`db:prepare` 含む）を拒否した場合、または worktree の依存が共有リンクの場合は、これらを実行しないでください。連鎖コマンドは一部が該当するだけで全体が拒否されるため、分けて実行してください。\n' +
        '- `prisma validate` と `prisma format` は拒否されません。対象プロジェクト自身の規則が worktree でのスキーマ編集を許す場合を除き、worktree でスキーマや migration を作らないでください。\n' +
        '- 生成クライアントの内容を見たいときは、primary や `node_modules/.prisma` を読まず、`schema.prisma` 本体を読んでください。\n' +
        '- 必要なスキーマ変更と migration の内容を verify に記録し、適用とクライアント再生成はメインチェックアウトでユーザーが行うものとしてください。'
    : '\n\n## When a prisma operation is rejected\n' +
        '- If the pre-execution hook rejects `prisma generate` / `prisma db push` / `prisma migrate` (including `db:prepare`), or the worktree dependencies are a shared link, do not run them. A chained command is rejected as a whole when any part matches, so run the parts separately.\n' +
        '- `prisma validate` and `prisma format` are not rejected. Do not edit the Prisma schema or create migrations in the worktree unless the target project own rules allow it.\n' +
        '- To inspect the generated client, read `schema.prisma` itself, not the primary checkout or `node_modules/.prisma`.\n' +
        '- Record the needed schema change and migration in verify; applying it and regenerating the client is left to the user in the main checkout.';
}

/**
 * The plan section of the implementer prompt: heading, the line identifying
 * the saved approved version (planIdentityLine), then the plan itself.
 *
 * @param header - Section heading / 見出し
 * @param plan - plan.md content / plan.md の内容
 * @param language - Output language / 出力言語
 * @returns The section, starting with a blank line / 空行から始まるセクション
 */
export function buildPlanSection(header: string, plan: string, language: 'ja' | 'en'): string {
  return `\n\n${header}\n\n${planIdentityLine(plan, language)}\n\n${plan}`;
}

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
  let ctx = `${taskInfo}${goalAnchor ? `\n\n${goalAnchor}` : ''}`;
  // Recall prior knowledge for the implementer too — known pitfalls and past
  // design decisions should steer the actual code changes, not just research.
  const memory = await observeWorkflowStage(taskId, 'context.buildMemoryContext', () =>
    snapshotSection(taskId, 'memory', () => buildMemoryContext(taskId, task, language)),
  );
  if (memory) {
    ctx += `\n\n${memory}`;
  }
  // Known pitfalls from the knowledge graph: gate rejections this task's
  // type/technologies have historically hit, with cause-specific advice.
  const pitfalls = await observeWorkflowStage(taskId, 'context.buildKnownPitfallsSection', () =>
    snapshotSection(taskId, 'pitfalls', () => buildKnownPitfallsSection(task, language)),
  );
  if (pitfalls) {
    ctx += `\n\n${pitfalls}`;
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
    ctx += `\n\n${implementLessons}`;
  }
  // Repair-risk tactics — see the researcher context for rationale.
  const implementRepairRisk = await buildRepairRiskTacticSection(
    taskId,
    task,
    'implement',
    language,
  );
  if (implementRepairRisk) {
    ctx += `\n\n${implementRepairRisk}`;
  }
  // Hypothesis ledger: the implementer's concrete changes + test results are
  // prime evidence — surface open/proven hypotheses and how to record it.
  const hypothesis = await snapshotSection(taskId, 'hypothesis', () =>
    buildHypothesisContext(taskId, language),
  );
  if (hypothesis) {
    ctx += `\n\n${hypothesis}`;
  }
  // CBR (R9): only when there is NO plan (lightweight) — with a plan the
  // planner already consumed the solved case, and re-injecting it here
  // would bloat the largest context and could conflict with the plan.
  const implementerCase = plan ? null : await buildCaseContext(taskId, task, language);
  if (implementerCase) {
    ctx += `\n\n${implementerCase}`;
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
    ctx += `\n\n${texts.researchHeader}\n\n${researchBody}`;
  }
  // File-size awareness (task 600): current line counts of the plan's
  // over-limit files, measured BEFORE coding — CI-only discovery came too late.
  const fileSizeAwareness = plan ? buildFileSizeAwarenessSection(plan, language) : '';
  if (fileSizeAwareness) {
    ctx += `\n\n${fileSizeAwareness}`;
  }
  // ICON_POLICY.md is not @-imported by CLAUDE.md any more; point at it only for icon work.
  const iconPolicy = buildIconPolicySection(plan, research, language);
  if (iconPolicy) {
    ctx += `\n\n${iconPolicy}`;
  }
  if (plan) {
    ctx += buildPlanSection(texts.planHeader, plan, language);
  }
  if (question) {
    ctx += `\n\n${texts.reviewHeader}\n\n${question}`;
  }
  const feedbackBody = verifyFeedback
    ? budgetSection(budgetMode, 'implementer.verifyFeedback', verifyFeedback)
    : verifyFeedback;
  if (feedbackBody) {
    const header =
      language === 'ja'
        ? '# 検証 / CI からの差し戻し（前回の失敗 — 必ず対応すること）'
        : '# Verification / CI feedback (previous failure — must address)';
    ctx += `\n\n${header}\n\n${feedbackBody}`;
  }
  const hold = await buildSelfCheckHoldSection(taskId, language).catch(() => ''); // 1583: why the last self-check was held
  if (hold) ctx += `\n\n${hold}`;
  ctx += await buildPlanQuestionBlockSection(taskId, language); // 1596: stop at the question limit
  const implementerLead = plan ? texts.leadWithPlan : texts.leadNoPlan;
  // Task 1586: past findings related to the change scope, rebuilt on every dispatch.
  const scoped = { plan, research };
  const constraints = await withReviewViewpoints(taskId, texts.constraints, scoped, language);
  ctx += `\n\n${implementerLead}\n\n${constraints}\n\n${questionFormat}\n\n${styleRule}`;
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
