/**
 * phase-timeline/live-tail
 *
 * The part of the live log that belongs to the current execution.
 */

/**
 * The raw stream spans the whole session, and each execution (repair retries
 * included) emits its own start banner.
 *
 * @param liveLogs - Raw live log lines / ライブログ行
 * @returns The lines from the last start banner, or all of them / 現在の実行の行
 */
export function currentRunTail(liveLogs: string[]): string[] {
  for (let i = liveLogs.length - 1; i >= 0; i--) {
    if (liveLogs[i].includes('Starting execution')) return liveLogs.slice(i);
  }
  return liveLogs;
}
