/**
 * concern-location-file
 *
 * Reads the first source/config file name out of a concern's free-text location.
 * Does not resolve paths or check that the file exists.
 */

// ASCII only so that adjoining Japanese text is not swallowed; the lookahead rejects
// directory names ("chart.js/") and longer extensions (".jsonl", ".ts.snap").
const FILE_NAME =
  /(?:\[[A-Za-z0-9_.]+\]|[A-Za-z0-9_$@+.-])+\.(?:tsx|ts|json|js|cjs|mjs|rs|yml|yaml|md|css)(?![A-Za-z0-9_/\\]|\.[A-Za-z0-9_])/;

/**
 * The first file name in a location, without its directories.
 *
 * @param location - Concern location text / 懸念の対象箇所
 * @returns The file name, or null when there is none / ファイル名（無ければ null）
 */
export function fileNameOfLocation(location: string | null | undefined): string | null {
  return location?.match(FILE_NAME)?.[0] ?? null;
}
