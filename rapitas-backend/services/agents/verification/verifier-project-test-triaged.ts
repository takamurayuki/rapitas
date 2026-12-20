/**
 * verifier-project-test-triaged
 *
 * The triage branch of `testProject`: when the bulk test run failed, re-run the
 * related files one by one and build the `test` check from the outcome. Split out of
 * verifier-project-typecheck-test.ts (file-size limit, task 1864). Not responsible
 * for running the bulk commands or for the plain (no-triage) check.
 */
import { join, relative } from 'path';
import { isNodeTestCommand, isNodeTestFile } from './node-test-runner';
import { findRelatedTestFiles, TEST_FILE_RE } from './related-tests';
import { isShellSafePath } from './shell-safe-path';
import { triageTestFailures, type TriageRunnerOpts } from './test-triage';
import { buildTriagedTestCheck } from './test-triage-report';
import { MAX_DETAIL_CHARS, type VerificationCheck } from './verification-check-types';

/** Inputs of the triage branch, taken from the failed bulk run. */
export interface TriagedTestInput {
  projectRoot: string;
  workdir: string;
  relFiles: string[];
  /** The bulk commands that ran. */
  commands: string[];
  /** Raw failure output of the bulk run. */
  failures: string[];
  /** Worst exit code of the bulk commands. */
  bulkExitCode?: number;
  /** Injection point for tests. */
  triageOpts?: TriageRunnerOpts;
}

/**
 * Builds the `test` check after a failed bulk run, or returns null when there is no
 * scoped file to triage (the caller then reports the raw failure).
 *
 * @param input - Failed bulk run and its scope / 失敗した一括実行とその範囲
 * @param annotate - Adds the bulk measure and notes; `carryBulkMeasure` false leaves the bulk exit code off / 注記付与
 * @returns The annotated check, or null when nothing can be triaged / 検査、または null
 */
export async function triagedTestCheck(
  input: TriagedTestInput,
  annotate: (
    check: VerificationCheck,
    isCounted: (command: string) => boolean,
    carryBulkMeasure: boolean,
  ) => VerificationCheck,
): Promise<VerificationCheck | null> {
  const { projectRoot, workdir, relFiles, commands, failures } = input;
  const projectRel = relFiles.map((f) =>
    relative(projectRoot, join(workdir, f)).replace(/\\/g, '/'),
  );
  const changedTests = projectRel.filter((f) => TEST_FILE_RE.test(f));
  const related = findRelatedTestFiles(projectRoot, projectRel);
  const candidates = [...new Set([...changedTests, ...related])].filter(isShellSafePath);
  // Triage only what ran: non-node files are not run when every command is node.
  const scopedFiles = commands.every(isNodeTestCommand)
    ? candidates.filter((f) => isNodeTestFile(projectRoot, f))
    : candidates;
  if (scopedFiles.length === 0) return null;
  // NOTE: null triage = indeterminate; never fall through to the raw fail-closed return (task 659).
  let failingFiles: string[] | undefined;
  const triage = await triageTestFailures(projectRoot, workdir, scopedFiles, {
    ...input.triageOpts,
    onCurrentFailing: (files) => {
      failingFiles = files;
    },
  });
  const triaged = buildTriagedTestCheck({
    triage,
    scopedFiles,
    failingFiles,
    rawFailures: failures,
    commandCount: commands.length,
    maxDetailChars: MAX_DETAIL_CHARS,
    bulkExitCode: input.bulkExitCode,
  });
  // After triage only new failures are counted (node: one command per file).
  const isNew = (c: string) => !!triage?.newFailures.some((f) => c.endsWith(` "${f}"`));
  // NOTE: Only the record of an unstable bulk run (every file passed alone) drops the bulk exit
  // code and failed count: exitCode 3 on an ok check is what made the 1854 pass read as a failure.
  // Pre-existing / indeterminate outcomes keep them as before.
  // The count comes from the one-by-one runs (task 1864), not the failed bulk run.
  return annotate(triaged, isNew, !triaged.bulkRun?.unstable);
}
