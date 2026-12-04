/**
 * test-check-notes
 *
 * Adds to the `test` check what the commands' exit codes alone cannot say: node
 * runs whose count could not be read, tests in scope that were not run, and
 * paths that could not be written into a command.
 * Not responsible for running tests or triaging failures.
 */
import { MAX_DETAIL_CHARS, type VerificationCheck } from './verification-check-types';

/** The parts of a measured run the notes need. */
interface NotedRun {
  command: string;
  res: { stdout: string; stderr: string };
  unreadableReason?: string;
}

/**
 * An unreadable run or an unsafe path fails the check; a not-run test is recorded first in
 * `details` without changing the verdict or the passed count.
 *
 * @param check - Check built from the run results (after triage) / 実行結果の検査
 * @param runs - Measured runs / 計測した実行
 * @param notRunTests - Tests in scope that had no command / 走らせなかったテスト
 * @param isCounted - Whether `check.errorCount` already includes this command / 集計済みか
 * @param unsafePaths - Tests whose path cannot be passed to a shell / 安全に渡せないテスト
 * @returns The annotated check / 注記を付けた検査
 */
export function annotateTestCheck(
  check: VerificationCheck,
  runs: NotedRun[],
  notRunTests: string[],
  isCounted: (command: string) => boolean,
  unsafePaths: string[] = [],
): VerificationCheck {
  const unreadable = runs.flatMap(({ command, res, unreadableReason }) =>
    unreadableReason
      ? [
          `${command}: test count unreadable — ${unreadableReason}\n` +
            (res.stdout || res.stderr).slice(-1000),
        ]
      : [],
  );
  const failing = unreadable.length + unsafePaths.length;
  if (failing === 0 && notRunTests.length === 0) return check;
  // JSON.stringify keeps a newline or quote in a name from breaking the line.
  const unsafe = unsafePaths.map(
    (file) =>
      `${JSON.stringify(file)}: シェルで安全に渡せないパスのため走らせていない(失敗として扱う)`,
  );
  const notRun = notRunTests.map(
    (file) =>
      `${file}: 実行していません — ランナーがファイル単位に対応していない(成功には数えない)`,
  );
  return {
    ...check,
    // NOTE: Applied after triage too — triage re-runs without a reporter, so it
    // can report "no failure" for a run that never produced a readable result.
    ok: failing === 0 && check.ok,
    // errorCount is the number of failed commands (a command counts once), plus
    // one per unsafe path.
    errorCount:
      check.errorCount +
      unsafePaths.length +
      runs.filter((r) => r.unreadableReason && !isCounted(r.command)).length,
    // Unsafe and not-run lines go first so truncation cannot drop them.
    details: [...unsafe, ...notRun, ...unreadable, check.details]
      .join('\n\n')
      .slice(0, MAX_DETAIL_CHARS),
    notRunTests: notRunTests.length > 0 ? notRunTests : undefined,
  };
}
