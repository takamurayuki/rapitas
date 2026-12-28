/**
 * test-triage-report
 *
 * Maps a `triageTestFailures` outcome (a classification, or null when the
 * baseline comparison was indeterminate) onto the `test` VerificationCheck.
 * Extracted from automated-verifier.ts's testProject (file-size split) so the
 * null branch is a pure, directly testable function. Not responsible for
 * running tests or the triage itself.
 */
import type { VerificationCheck } from './automated-verifier';
import type { TriageResult } from './test-triage';
import type { BulkRunEvidence } from './verification-check-types';

/** Tail of the bulk failure output kept in `bulkRun.outputTail` (task 1864). */
export const BULK_OUTPUT_TAIL_CHARS = 1000;

export interface TriagedTestCheckInput {
  /** Triage classification, or null when the baseline comparison was indeterminate. */
  triage: TriageResult | null;
  /** Test files that were in scope for the triage (project-relative). */
  scopedFiles: string[];
  /** Raw per-command failure output from the scoped test run. */
  rawFailures: string[];
  /** Number of scoped test commands that were executed. */
  commandCount: number;
  /** Cap on the `details` field length. */
  maxDetailChars: number;
  /** Worst exit code of the bulk commands; kept in `bulkRun`, never on a passing record. */
  bulkExitCode?: number;
  /** Files that failed one by one; listed instead of the whole scope when triage is null. */
  failingFiles?: string[];
}

/**
 * Builds the `test` check from a triage outcome. A null triage is
 * INDETERMINATE, not "all new": the gate stays open (ok:true, errorCount:0)
 * and the unattributed files are surfaced via `indeterminateFailures` so the
 * caller can file a concern instead of blocking the task (task 659). A genuine
 * classification keeps the existing behaviour — only `newFailures` count. Files a
 * classification leaves `unattributed` are surfaced the same way as a null triage.
 *
 * @param input - Triage outcome plus the raw run evidence / トリアージ結果と生の実行証跡
 * @returns The `test` verification check / test チェック結果
 */
export function buildTriagedTestCheck(input: TriagedTestCheckInput): VerificationCheck {
  const { triage, scopedFiles, rawFailures, commandCount, maxDetailChars } = input;
  const rawDetail = rawFailures.join('\n\n');
  // NOTE: Kept on EVERY outcome of a failed bulk run (pass, unverifiable, new or pre-existing
  // failures, indeterminate): the tail of the output is the diagnosis, and `details` is cut at the head.
  const bulk = (unstable: boolean): { bulkRun?: BulkRunEvidence } =>
    rawFailures.length === 0
      ? {}
      : {
          bulkRun: {
            unstable,
            exitCode: input.bulkExitCode ?? 1,
            failedFiles: scopedFiles.filter((f) => rawDetail.replace(/\\/g, '/').includes(f)),
            outputTail: rawDetail.slice(-BULK_OUTPUT_TAIL_CHARS),
          },
        };
  if (triage === null) {
    const unattributed = input.failingFiles ?? scopedFiles;
    return {
      name: 'test',
      ran: true,
      ok: true,
      errorCount: 0,
      details: [
        `${commandCount} test command(s) failed, but the baseline comparison was indeterminate`,
        '(no usable baseline, its runs disagreed, or item names not comparable), so the failures could not be',
        'attributed to this change. Skipped as a hard gate; reported to the concern backlog.',
        `Unattributed scoped test files: ${unattributed.join(', ')}`,
        '',
        rawDetail,
      ]
        .join('\n')
        .slice(0, maxDetailChars),
      indeterminate: true,
      indeterminateFailures: unattributed,
      ...bulk(false),
    };
  }
  const { preExisting, newFailures } = triage;
  const newOk = newFailures.length === 0;
  // Every file passed alone: the bulk failure was instability, not a defect (task 1864).
  const unstable = newOk && preExisting.length === 0;
  if (newOk && triage.unreadableReason) {
    // NOTE: a pass without a readable count would only move the 1854 mismatch elsewhere;
    // unverifiable stops the job instead of bouncing it to the implementer.
    return {
      name: 'test',
      ran: false,
      ok: false,
      errorCount: 0,
      unverifiable: true,
      details:
        `test: the passed-case count could not be read after triage — ${triage.unreadableReason}`.slice(
          0,
          maxDetailChars,
        ),
      ...bulk(unstable),
    };
  }
  const base = newOk
    ? `${commandCount} test command(s): passed (${preExisting.length} pre-existing failure(s) excluded)`
    : rawDetail.slice(0, maxDetailChars);
  // NOTE: With unattributed files the names go first: `details` is cut at the tail.
  const { unattributed } = triage;
  const disagreed = triage.unattributedReason === 'baseline-disagreed';
  const attribution =
    unattributed === undefined
      ? ''
      : [
          disagreed
            ? `New failing test files: ${newFailures.join(', ') || 'none'}`
            : `Failing test files added by this change: ${newFailures.join(', ')}`,
          `Unattributed (${disagreed ? 'baseline runs disagreed or item names not comparable' : 'baseline unavailable'}): ${unattributed.join(', ') || 'none'}`,
          '',
          '',
        ].join('\n');
  return {
    name: 'test',
    ran: true,
    ok: newOk,
    errorCount: newFailures.length,
    ...(newOk && triage.passedCount !== undefined ? { passedCount: triage.passedCount } : {}),
    details: unstable
      ? `${base}\nThe bulk run failed but every file passed alone (see bulkRun).`
      : attribution
        ? `${attribution}${base}`.slice(0, maxDetailChars)
        : base,
    ...(unattributed?.length ? { indeterminate: true, indeterminateFailures: unattributed } : {}),
    preExistingFailures: preExisting.length > 0 ? preExisting : undefined,
    ...bulk(unstable),
  };
}
