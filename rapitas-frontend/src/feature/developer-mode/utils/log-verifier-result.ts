/**
 * log-verifier-result
 *
 * Renames the CLI's success result line of a run that has post-verify stages,
 * so 「実行完了」 is not shown while the task is still being processed. Not
 * responsible for wording it (log-patterns/verify-stage-patterns).
 */

const SUCCESS_RESULT = /^\[Result:(?=\s*(completed|success)\b)/;
const STAGE_LINE = /^\[VerifyStage\] /;
// Same run boundary as log-result-merge.
const RUN_START = /\bStarting execution\b/;

/**
 * Applies to the last success result of each run that has stage lines: the
 * stages can start before the verifier's result (verify.md saved mid-run) or
 * after it.
 *
 * @param lines - Log lines in order, results already merged / 結果まとめ済みのログ行
 * @returns Lines with those results renamed / 該当する結果行を言い換えた行
 */
export function rephraseVerifierResults(lines: string[]): string[] {
  if (!lines.some((line) => STAGE_LINE.test(line))) return lines;
  const runs: string[][] = [[]];
  for (const line of lines) {
    if (RUN_START.test(line) && runs[runs.length - 1].length > 0) runs.push([]);
    runs[runs.length - 1].push(line);
  }
  return runs.flatMap((run) => {
    if (!run.some((line) => STAGE_LINE.test(line))) return run;
    let target = -1;
    run.forEach((line, i) => {
      if (SUCCESS_RESULT.test(line)) target = i;
    });
    return run.map((line, i) =>
      i === target ? line.replace(SUCCESS_RESULT, '[VerifierResult:') : line,
    );
  });
}
