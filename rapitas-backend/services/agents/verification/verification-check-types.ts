/**
 * verification-check-types
 *
 * Shapes shared by the automated verifier and its split-out check modules:
 * one check result, the overall result and the caller options. Holds no
 * logic. Split out of automated-verifier.ts (file-size limit, task 1602).
 */
import type { RuntimeEnvCause } from './runtime-smoke/runtime-server-registry-types';

/** Cap how much raw output a check keeps in its `details`. */
export const MAX_DETAIL_CHARS = 2_000;

/**
 * Why a documentation-only change needs the existing tests instead of a docs check.
 *
 * @param checks - Names of the docs checks with no means to run / 実行する手段が無い検査名
 * @returns One sentence for failure details and rejections / 失敗理由の一文
 */
export function docsAbsentReason(checks: readonly string[]): string {
  return `このプロジェクトには文書の検査が無いので、既存のテストの実行が要る（${checks.join(', ')}）`;
}

/** Every check name the verifier can report. */
export type VerificationCheckName =
  | 'lint'
  | 'typecheck'
  | 'test'
  | 'format'
  | 'generated-sync'
  | 'scope'
  | 'coverage'
  | 'runtime'
  | 'tamper'
  | 'acceptance'
  | 'schema-change'
  | 'red-state'
  | 'file-size'
  // NOTE: task 1602 — CI/pre-save parity checks run from the shared catalog.
  | 'import-graph'
  | 'docs-drift'
  | 'todos'
  | 'secret'
  | 'attribution'
  // NOTE: task 1686 — checks only CI ran before (ci-only-checks/).
  | 'gitleaks'
  | 'sqlite-compat'
  // NOTE: task 1836 — CI's pretest:ci registration check, scoped to the changed tests.
  | 'unlisted-tests'
  // NOTE: task 1851 — CI's Markdownlint workflow, scoped to the changed .md files.
  | 'markdownlint'
  // NOTE: task 2064 — only in a project with docs/design/visual.md: colors added outside the CSS variables.
  | 'color-literal'
  // NOTE: task 1713 — present only when every changed file is documentation; the claim
  // reconciliation then asks for these instead of a test run (verify-claim.docs-only.ts).
  | 'docs-only'
  // NOTE: separate from docs-only: only this proves the plan and criteria name no test.
  | 'docs-no-named-tests'
  | 'docs-style'
  // NOTE: task 2097 — present only when only dependency declarations changed; the claim
  // reconciliation then asks for these instead of a test run (verify-claim.dependency-only.ts).
  | 'dependency-only'
  | 'dependency-versions'
  | 'dependency-no-named-tests'
  // NOTE: task 1781 — present only when the plan declares no file AND the diff was read as
  // empty; the claim reconciliation then asks for no test run (verify-claim.no-change.ts).
  | 'no-change'
  // NOTE: separate from no-change, like docs-no-named-tests: a named test must still run.
  | 'no-change-no-named-tests';

/** What the failed bulk run left behind once the one-by-one reruns all passed (task 1864). */
export interface BulkRunEvidence {
  /** True when the bulk run failed although every file passed alone; false when a file still fails or the count is unreadable. */
  unstable: boolean;
  /** Worst exit code of the bulk commands. */
  exitCode: number;
  /** Scoped test files named in the bulk failure output (forward slashes). */
  failedFiles: string[];
  /** Last 1,000 characters of the bulk failure output. */
  outputTail: string;
}

export interface VerificationCheck {
  name: VerificationCheckName;
  /** Whether the check was applicable and actually executed. */
  ran: boolean;
  /** True when the check passed (no new failures in the changed files). */
  ok: boolean;
  /** Number of failures attributed to the agent's changes. */
  errorCount: number;
  /** Truncated, human-readable evidence (real command output). */
  details: string;
  /**
   * True when the check SHOULD have run (tooling configured) but could not
   * execute — the gate fails closed instead of silently treating it as passed.
   */
  unverifiable?: boolean;
  /**
   * True when the check SHOULD have run but did not, and the gate lets it pass
   * (task 1686). Distinct from "not applicable"; never counted as passed.
   */
  notExecuted?: boolean;
  /**
   * The project has no script for this docs check, in the worktree or at the
   * diff base (task 2036). Distinct from "has it but did not run".
   */
  noMeans?: boolean;
  passedCount?: number;
  /** Failed test CASES measured from the runner report (not failed commands: see errorCount). */
  failedCount?: number;
  /** Worst exit code of the test commands that ran (0 = all exited 0). */
  exitCode?: number;
  /**
   * Set on a passing `test` check whose bulk run failed but whose files all passed one by one
   * (task 1864). Kept apart from `exitCode` / `details` so the pass record stays a pass and the
   * bulk failure's evidence is not cut by the `details` cap.
   */
  bulkRun?: BulkRunEvidence;
  /** Per-file times of a timed-out test run (task 1722); also leads `details`. */
  timingNote?: string;
  cause?: RuntimeEnvCause;
  /**
   * Test files that failed before the agent's changes (pre-existing failures).
   * Only set on 'test' checks when triage detected at least one pre-existing failure.
   * These are excluded from errorCount/ok so they don't false-block the gate.
   */
  preExistingFailures?: string[];
  /** Failures unattributable (baseline comparison indeterminate after retries) — not counted. */
  indeterminate?: boolean;
  /** Scoped test files left unattributed. Only set with `indeterminate` (task 659). */
  indeterminateFailures?: string[];
  /** Tests in scope that were not run (task 1610); never counted as passed. */
  notRunTests?: string[];
  /**
   * Out-of-plan changed files (repo-relative). Only set on failing 'scope'
   * checks — structured input for the history-contamination classifier
   * (worktree-rebuild-recovery), which must not re-parse `details` text.
   */
  offendingFiles?: string[];
  /** Repo-relative files the failure points at (task 1602; set on failing checks). */
  failureFiles?: string[];
  /** What the real gate (CI / pre-save) reports for this check (task 1602). */
  gateMessage?: string;
  /** How to fix a failure of this check (task 1602). */
  fixHint?: string;
  /** True when the check is reported but excluded from the overall verdict. */
  advisory?: boolean;
}

export interface VerificationResult {
  /** True when every check that ran passed. */
  ok: boolean;
  /** 設定・文書・削除を含む全変更パス（リポジトリ相対）。 */
  changedFiles: string[];
  checks: VerificationCheck[];
  /** One-line human summary. */
  summary: string;
  /** True when a check was unverifiable (tooling couldn't run) — distinct from a normal failure: self-repair can't fix it. */
  unverifiable?: boolean;
  /** Three-way verdict (task 1099): 'fail' beats 'unknown'. */
  verdict: 'pass' | 'fail' | 'unknown';
}

/** Optional inputs for runAutomatedVerification. */
export interface VerificationOptions {
  /** plan.md content; parseable paths in it also drive the (advisory) scope check. */
  planContent?: string | null;
  /**
   * True only when the task was confirmed to have no plan. Lets a documentation-only
   * change be judged on its criteria alone; a failed plan read must leave it unset.
   */
  planConfirmedAbsent?: boolean;
  /** Extra paths the tamper tripwire accepts — plan-less tasks' spec-declared tests. */
  tamperAllowlist?: string[];
  /**
   * Force the coverage gate for this run (bug-fix tasks must ship a
   * reproducing test) regardless of the RAPITAS_REQUIRE_TESTS env opt-in.
   */
  requireTests?: boolean;
  /**
   * The branch this task's worktree was actually cut from (e.g.
   * `AgentExecutionConfig.targetBranch`), tried before the develop/main/master
   * guess when resolving the diff base. See diffBaseRef's doc comment.
   */
  preferredBaseBranch?: string | null;
  /**
   * Task whose Theme's runtimeConfigJson the runtime-smoke stage should
   * prefer over a rapitas.runtime.json file, if set. See
   * runtime-config.ts's resolveRuntimeConfig.
   */
  taskId?: number;
  /**
   * The task's acceptance criteria; when non-empty the ADVISORY acceptance
   * self-check matches each criterion against the changed files (task 617 —
   * bounce classes A/B were 44% of verify bounces). Omit to skip the check.
   */
  acceptanceCriteria?: string[];
  /**
   * Task title + description, used by the acceptance self-check's
   * unrelated-diff (608-type) detection alongside the criteria tokens.
   */
  taskText?: string;
}
