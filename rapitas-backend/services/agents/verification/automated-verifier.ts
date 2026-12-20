/**
 * automated-verifier
 *
 * Runs REAL lint + typecheck against an agent's worktree changes and reports
 * whether the agent INTRODUCED any failures. Replaces prose-only verify.md
 * claims with actual command output. Scoped to the agent's changed files (and,
 * for tsc, errors are filtered to those files) so pre-existing problems in the
 * project don't cause false gating. Monorepo-aware: groups changed files by the
 * nearest package.json and runs the tooling per project root. All subprocesses
 * run ASYNChronously (spawn) — never execSync — so a slow tsc/eslint can't
 * block the single-threaded backend event loop. Optionally also runs the
 * project's test suite (opt-in via RAPITAS_VERIFY_TESTS) so the gate covers
 * runtime breakage, not just lint/types. Not responsible for committing or
 * the retry loop.
 *
 * NOTE: task 1602 split the per-check implementations into verifier-*.ts and
 * verification-check-types.ts (file-size limit). Everything they export is
 * re-exported below so existing importers and `mock.module` users keep working.
 */
import { generatedSyncCheck, ciParityChecks } from './generated-sync-check';
import { coverageCandidates } from './coverage-test-files';
import { parsePlanFiles, evaluateScopeCheck } from './scope-check';
import { evaluateAcceptanceSelfCheck } from './acceptance-self-check';
import { schemaChangeGateCheck, collectHardGateChecks } from './schema-change-gate';
import { resolveForbiddenChangeOverride } from './schema-change-gate';
import { runProjectChecks } from './quiet-verification';
import {
  getAllChangedFiles,
  getChangedCodeFiles,
  groupByProjectRoot,
} from './verifier-changed-files';
import { formatProject } from './verifier-project-format';
import { lintProject, mergeChecks } from './verifier-project-lint';
import { testProject, typecheckProject } from './verifier-project-typecheck-test';
import { docsEvidence } from './existing-test-suite';
import { coverageCheck, tamperCheck } from './verifier-task-gates';
import { runCatalogChecks } from './check-catalog/catalog-checks';
import { namedTestMentions } from './check-catalog/docs-checks';
import { isDocsOnlyChange } from './docs-only-files';
import { runCiOnlyChecks } from './ci-only-checks';
import { noChangeChecks } from './check-catalog/no-change-checks';
import { dependencyEvidence } from './check-catalog/dependency-checks';
import { formatCheckSummary } from './verification-report';
import {
  reportViolationCheck,
  resolveReportVerdict,
} from '../../workflow/report-deliverable/report-declaration';
import { attachFailureHints } from './check-catalog/failure-hints';
import { timeCheck, timeCheckSync, trackVerificationSuite } from './check-timing';
import { relative } from 'node:path';
import type {
  VerificationCheck,
  VerificationOptions,
  VerificationResult,
} from './verification-check-types';

export { generatedSyncCheck } from './generated-sync-check';
export type {
  VerificationCheck,
  VerificationCheckName,
  VerificationOptions,
  VerificationResult,
} from './verification-check-types';
export { diffBaseRef, getAllChangedFiles, groupByProjectRoot } from './verifier-changed-files';
export { formatProject } from './verifier-project-format';
export { parseEslintErrorCount, lintProject, mergeChecks } from './verifier-project-lint';
export {
  parseTscErrorFiles,
  typecheckProject,
  testProject,
} from './verifier-project-typecheck-test';
export {
  looksLikeBugFixTask,
  looksLikeTrivialTask,
  requiresTestsForTask,
  tamperCheck,
  coverageCheck,
} from './verifier-task-gates';

/**
 * Overall verdict across checks. 'scope' and 'acceptance' are ADVISORY — both
 * are token-matching heuristics whose false positives must not block a
 * genuinely green change (see the NOTE above the staticOk call site; scope's
 * hard→advisory demotion history is task 298). Exported for unit tests that
 * pin the advisory exclusion. A check marked `advisory` (task 1602: the
 * pre-save attribution dry-run) is reported the same way and excluded too.
 *
 * @param checks - Individual check results. / 各チェック結果
 * @returns Hard-gate verdict. / 総合判定
 */
export function computeOverallOk(checks: VerificationCheck[]): boolean {
  return checks
    .filter((c) => c.name !== 'scope' && c.name !== 'acceptance' && !c.advisory)
    .every((c) => c.ok);
}

/**
 * Runs automated lint + typecheck + scoped-test (+ plan-scope) verification on
 * an agent's worktree.
 *
 * @param workdir - The agent's git worktree path / エージェントの worktree パス
 * @param options - Optional plan content for the scope check / scope判定用plan
 * @returns Structured verification result / 構造化された検証結果
 */
export async function runAutomatedVerification(
  workdir: string,
  options: VerificationOptions = {},
): Promise<VerificationResult> {
  return trackVerificationSuite(() => runChecks(workdir, options));
}

async function runChecks(
  workdir: string,
  options: VerificationOptions,
): Promise<VerificationResult> {
  // Full diff (not just code files): scope violations and tampering can live in docs/config/CI too.
  const [changedFiles, allChanged] = await timeCheck('changed-files', async () => [
    await getChangedCodeFiles(workdir, options.preferredBaseBranch),
    await getAllChangedFiles(workdir, options.preferredBaseBranch),
  ]);
  const planFiles = options.planContent ? parsePlanFiles(options.planContent) : null;
  // Task 1866: judged here, not by callers, so every route agrees. `exempt` is a
  // declared report with a confirmed empty diff: nothing for tests or an app launch.
  const report = await resolveReportVerdict(options.taskId, workdir, options.preferredBaseBranch);
  const exempt = report.kind === 'exempt';

  const scopeCheck: VerificationCheck | null =
    options.planContent && planFiles
      ? timeCheckSync('scope', () => evaluateScopeCheck(allChanged, planFiles))
      : null;
  // Anti-tampering + schema-change (task 892) HARD gates — always evaluated,
  // even with no code file changed (a CI/hook-only diff is exactly the case).
  const allow = options.tamperAllowlist ?? [];
  const tamperPlan = allow.length ? [...(planFiles ?? []), ...allow] : planFiles;
  const tamper = timeCheckSync('tamper', () =>
    tamperCheck(allChanged, tamperPlan, options.planContent),
  );
  const schemaGate = await timeCheck('schema-change', async () => {
    const override = await resolveForbiddenChangeOverride(options.taskId);
    return schemaChangeGateCheck(allChanged, planFiles, override);
  });
  const hardGateChecks = collectHardGateChecks(scopeCheck, tamper, schemaGate);
  // An empty diff skips scoped static commands, but does not prove that a
  // configured runtime works (for example after restoring a merged task).
  // Continue to the runtime stage and preserve unavailable/failed evidence.
  const groups = groupByProjectRoot(workdir, changedFiles);
  const lintParts: VerificationCheck[] = [];
  const typeParts: VerificationCheck[] = [];
  const testParts: VerificationCheck[] = [];
  const formatParts: VerificationCheck[] = [];
  for (const [projectRoot, relFiles] of groups) {
    const at = { project: relative(workdir, projectRoot).replace(/\\/g, '/') || '.' };
    const [lint, type, test, format] = await runProjectChecks({
      lint: () => timeCheck('lint', () => lintProject(projectRoot, workdir, relFiles), at),
      type: () =>
        timeCheck('typecheck', () => typecheckProject(projectRoot, workdir, relFiles), at),
      test: () =>
        timeCheck(
          'test',
          () =>
            testProject(projectRoot, workdir, relFiles, {
              triageOpts: { preferredBaseBranch: options.preferredBaseBranch },
            }),
          at,
        ),
      format: () =>
        timeCheck(
          'format',
          () => formatProject(projectRoot, workdir, relFiles, options.preferredBaseBranch),
          at,
        ),
    });
    if (lint) lintParts.push(lint);
    if (type) typeParts.push(type);
    if (test) testParts.push(test);
    if (format) formatParts.push(format);
  }
  // An empty, documentation-only or dependency-only diff selects no tests, so run the tests its plan / criteria name instead (named-tests.ts), or the
  // whole suite when a docs check has no means to run (existing-test-suite.ts).
  const docs = await docsEvidence(workdir, allChanged, options.preferredBaseBranch);
  const namedTests = namedTestMentions(
    options.planContent,
    options.acceptanceCriteria,
    options.planConfirmedAbsent,
  );
  const { preferredBaseBranch: base } = options;
  const deps = await dependencyEvidence(workdir, allChanged, namedTests, base);
  if (!exempt && (allChanged.length === 0 || isDocsOnlyChange(allChanged) || deps.length > 0)) {
    const names = [options.planContent, ...(options.acceptanceCriteria ?? [])];
    const extra = await timeCheck('test', () => docs.runTests(names), { project: docs.project });
    if (extra) testParts.push(extra);
  }

  const coverage = timeCheckSync('coverage', () =>
    coverageCheck(coverageCandidates(workdir, allChanged), options.requireTests),
  );
  const redState = await timeCheck('red-state', async () => {
    const { maybeRunRedStateCheck } = await import('./red-state-check');
    return maybeRunRedStateCheck(workdir, changedFiles, coverage, options.preferredBaseBranch);
  });
  // CI-parity checks (prettier, Prisma generated-artifact sync, line-limit
  // ratchet): each hard-fails CI, so catching it here saves a ci_repair round.
  const generatedSync = timeCheckSync('generated-sync', () => generatedSyncCheck(allChanged), {
    project: 'prisma',
  });
  const parity = await ciParityChecks(workdir, allChanged);
  // Task 1602: the checks the real gates run that the scoped commands above
  // cannot see (import-graph, docs-drift, HACK/FIXME ceilings, pre-save dry-run).
  const catalog = await runCatalogChecks(workdir, allChanged, options.taskId, namedTests);
  // Task 1686: checks only CI ran before (gitleaks, SQLite compatible suite).
  const ciOnly = await runCiOnlyChecks(workdir, allChanged, options.preferredBaseBranch);
  // Task 1781: the proof that "no change needed" is real, so no test run is asked for.
  const noChange = await noChangeChecks(workdir, {
    allChanged,
    planContent: options.planContent,
    namedTests,
    preferredBaseBranch: options.preferredBaseBranch,
    reportDeclared: exempt,
  });
  // Acceptance self-check (ADVISORY, task 617): criterion↔diff token matching
  // over the FULL diff (criteria may reference docs/config, not just code).
  const criteria = options.acceptanceCriteria ?? [];
  const acceptance =
    criteria.length > 0
      ? timeCheckSync('acceptance', () =>
          evaluateAcceptanceSelfCheck({
            criteria,
            changedFiles: allChanged,
            taskText: options.taskText ?? '',
          }),
        )
      : null;
  const checks = [
    mergeChecks('lint', lintParts),
    mergeChecks('typecheck', typeParts),
    mergeChecks('test', testParts),
    ...(formatParts.length > 0 ? [mergeChecks('format', formatParts)] : []),
    ...(generatedSync ? [generatedSync] : []),
    ...parity,
    ...docs.mark(catalog),
    ...noChange,
    ...deps,
    ...(report.kind === 'violation' ? [reportViolationCheck(report.files)] : []),
    ...ciOnly,
    ...hardGateChecks,
    ...(coverage ? [coverage] : []),
    ...(redState ? [redState] : []),
    ...(acceptance ? [acceptance] : []),
  ];
  // Scope and acceptance are ADVISORY, not hard gates. A plan-scope deviation
  // while lint + typecheck + test are all green means the agent made valid,
  // working changes that merely touch a file the plan didn't list precisely
  // (e.g. a refactor's related caller). Hard-blocking on it stranded
  // legitimately-complete tasks and churned them forever (observed #298:
  // lint=ok/typecheck=ok/test=ok/scope=NG(1) → blocked, re-run, blocked…).
  // Acceptance shares the same weakness (Japanese criteria ↔ path token
  // matching), so it stays advisory too: the summary surfaces it to the
  // implementer, and adversarial-review + PR review still catch genuine
  // scope sprawl / unaddressed criteria. Gate on the CORRECTNESS checks only.
  const staticOk = computeOverallOk(checks);

  // Runtime smoke (Evaluator "actually run it" stage): only for projects that
  // opt in (Theme runtimeConfigJson or a rapitas.runtime.json file), and only
  // once the static checks pass — launching the app costs ~a minute and a
  // static failure bounces anyway. A runtime failure joins the same
  // verify-repair loop as any other check.
  if (staticOk && !exempt) {
    const { runRuntimeVerificationStage } = await import('./runtime-verification-stage');
    const runtime = await timeCheck('runtime', () =>
      runRuntimeVerificationStage(workdir, options.taskId, allChanged),
    );
    if (runtime) checks.push(runtime);
  }

  // What to fix and where, for the implementer reading the self-verify response.
  attachFailureHints(checks, allChanged, workdir);
  const unverifiable = checks.some((c) => c.unverifiable);
  const ok = computeOverallOk(checks);
  const verdict = !ok ? 'fail' : checks.some((c) => c.indeterminate) ? 'unknown' : 'pass';
  // 見落としの記録には、コード以外の設定・文書・削除パスも引き継ぐ。
  return {
    ok,
    changedFiles: allChanged,
    checks,
    summary: formatCheckSummary(checks),
    unverifiable,
    verdict,
  };
}

// NOTE: Rendering moved to verification-report.ts (file-size split); re-exported
// here so existing importers keep working.
export { renderVerificationMarkdown } from './verification-report';
