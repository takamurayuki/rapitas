/**
 * node-suite-summary
 *
 * Reads how many tests passed from the console output of a project's own test
 * script (`npm run test`) when that script ended in one `node --test` run. No
 * reporter can be attached to such a script, so the closing summary is all there
 * is. Not responsible for judging the run (verification-test-measurement.ts).
 */

/** The closing block of the spec (`ℹ`) and TAP (`#`) reporters, as the last thing printed. */
const SUMMARY_RE =
  /(?:^|\n)([ℹ#]) tests (\d+)\n\1 suites \d+\n\1 pass (\d+)\n\1 fail (\d+)\n\1 cancelled (\d+)\n\1 skipped (\d+)\n\1 todo (\d+)\n\1 duration_ms [\d.]+\s*$/;
const SUMMARY_START_RE = /^[ℹ#] tests \d+$/gm;
/** A file that defines no test is listed as one passing test named after the file. */
const FILE_ENTRY_RE = /^(?:✔|ok \d+ -) \S+\.[cm]?[jt]sx?(?: \([\d.]+ms\))?$/gm;
const ANSI_RE = /\u001b\[[\d;]*m/g;

/**
 * The passed count of a green whole-suite run.
 *
 * NOTE: Strict on purpose. Task 2127 was held because this one command had no
 * count, but a guessed count would be worse than a hold: two summaries, output
 * after the summary, a failure or a cut run all stay unmeasured.
 *
 * @param stdout - Console output of a run that exited 0 / 終了コード 0 の実行の標準出力
 * @returns Passed tests, or undefined when the output does not prove a count / 通過件数。読めないときは undefined
 */
export function parseNodeSuiteSummary(stdout: string): number | undefined {
  const text = stdout.replace(ANSI_RE, '').replace(/\r\n/g, '\n');
  const summary = text.match(SUMMARY_RE);
  if (!summary || text.match(SUMMARY_START_RE)?.length !== 1) return undefined;
  const [tests, pass, fail, cancelled, skipped, todo] = summary.slice(2).map(Number) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  if (fail + cancelled > 0 || pass + skipped + todo !== tests) return undefined;
  const passed = pass - (text.match(FILE_ENTRY_RE)?.length ?? 0);
  return passed > 0 ? passed : undefined;
}
