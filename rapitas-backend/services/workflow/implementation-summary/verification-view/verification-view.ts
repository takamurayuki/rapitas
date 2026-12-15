/**
 * verification-view
 *
 * Shapes the latest self-verification job for the implementation summary.
 * Pure: reads nothing and never starts a verification.
 */
import { homedir, tmpdir } from 'node:os';
import type { VerificationJobRecord } from '../../verification-job-store';
import { redactPaths, type RedactRoots } from './redact-paths';
import { isContentChanged, type CurrentContent } from './content-snapshot';

/** One check as shown to the user. */
export interface VerificationCheckView {
  name: string;
  ran: boolean;
  ok: boolean;
  indeterminate: boolean;
  unverifiable: boolean;
  errorCount: number;
  advisory: boolean;
  details: string;
}

/** The self-verification part of the summary. */
export interface VerificationView {
  runId: string;
  status: VerificationJobRecord['status'];
  ok: boolean | null;
  unverifiable: boolean;
  finishedAt: string | null;
  /**
   * True when the code changed since the run (without a content record: HEAD moved);
   * null when it cannot be told. / 古い結果か
   */
  stale: boolean | null;
  checkCounts: { passed: number; failed: number; unknown: number } | null;
  /** Passed test CASES, when recorded. / 通過ケース数 */
  testPassed: number | null;
  /** Failed test execution UNITS (not cases). / 失敗した実行単位の数 */
  testFailed: number | null;
  tests: { command: string; exitCode: number | null }[];
  checks: VerificationCheckView[];
}

const TEST_COMMAND_RE = /(test|vitest|jest|pytest)/i;

/**
 * Build the view of a verification job.
 *
 * @param job - Latest job, or null. / 直近の検証ジョブ
 * @param context - Current HEAD, content and live worktree paths. / 現在のHEAD・中身・作業場所
 * @returns View with absolute paths removed, or null without a job. / 表示用データ
 */
export function buildVerificationView(
  job: VerificationJobRecord | null,
  context: {
    currentHead: string | null;
    worktreePaths: string[];
    currentContent?: CurrentContent | null;
  },
): VerificationView | null {
  if (!job) return null;
  const roots: RedactRoots = {
    // The recorded path stays valid for redaction after the worktree is cleaned up.
    worktreePaths: [job.worktreePath, ...context.worktreePaths].filter((p): p is string => !!p),
    homeDirs: [homedir()],
    tmpDirs: [tmpdir()],
  };
  const checks = job.checks;
  const undecided = (c: { unverifiable?: boolean; indeterminate?: boolean }) =>
    Boolean(c.unverifiable || c.indeterminate);
  const test = checks?.find((c) => c.name === 'test');
  // A recorded content decides alone: the verified work is committed after the run,
  // which moves HEAD without changing a byte. Jobs without a record compare HEAD.
  let stale: boolean | null = null;
  if (job.contentSnapshot) {
    if (context.currentContent) {
      stale = isContentChanged(job.contentSnapshot, context.currentContent);
    }
  } else if (job.revision && context.currentHead) {
    stale = job.revision !== context.currentHead;
  }

  return {
    runId: job.runId,
    status: job.status,
    ok: job.ok ?? null,
    unverifiable: job.unverifiable ?? false,
    finishedAt: job.finishedAt ?? null,
    stale,
    // A job without checks has no counts; zeros would read as "nothing failed".
    checkCounts: checks
      ? {
          passed: checks.filter((c) => c.ran && c.ok && !undecided(c)).length,
          failed: checks.filter((c) => c.ran && !c.ok && !undecided(c)).length,
          unknown: checks.filter(undecided).length,
        }
      : null,
    testPassed: test?.passedCount ?? null,
    testFailed: test?.ran && !undecided(test) ? test.errorCount : null,
    tests: (job.commands ?? [])
      .map((c) => ({ command: redactPaths(c.command, roots), exitCode: c.exitCode }))
      // Filtered after redaction so a directory named "…-tests" does not match.
      .filter((c) => TEST_COMMAND_RE.test(c.command)),
    checks: (checks ?? []).map((c) => ({
      name: c.name,
      ran: c.ran,
      ok: c.ok,
      indeterminate: c.indeterminate ?? false,
      unverifiable: c.unverifiable ?? false,
      errorCount: c.errorCount,
      advisory: c.advisory ?? false,
      details: redactPaths(c.details, roots),
    })),
  };
}
