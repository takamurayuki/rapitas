/**
 * log-verifier-result
 *
 * Renames the CLI's success result lines of a verifier run, so 「実行完了」 only
 * ever comes from the closing line of a proven run. Not responsible for wording
 * them (log-patterns/verify-stage-patterns).
 */

const SUCCESS_RESULT = /^\[Result:(?=\s*(completed|success)\b)/;
const BOUNDARY = /^\[VerifyStage\] boundary\b/;
const VERIFIER_LINE = /^\[VerifyStage\] (?!boundary\b)/;

/**
 * Applies to every success result between two run boundaries that carries a
 * verifier mark.
 *
 * @param lines - Log lines in order, results already merged / 結果まとめ済みのログ行
 * @returns Lines with those results renamed / 該当する結果行を言い換えた行
 */
export function rephraseVerifierResults(lines: string[]): string[] {
  if (!lines.some((line) => VERIFIER_LINE.test(line))) return lines;
  const runs: string[][] = [[]];
  for (const line of lines) {
    if (BOUNDARY.test(line)) runs.push([]);
    runs[runs.length - 1].push(line);
  }
  return runs.flatMap((run) =>
    run.some((line) => VERIFIER_LINE.test(line))
      ? run.map((line) => line.replace(SUCCESS_RESULT, '[VerifierResult:'))
      : run,
  );
}
