/**
 * key-resolver-child
 *
 * Runs a script in a fresh Bun process and reads its marked result line, for the
 * encryption-key-resolver tests. Holds no test cases and resolves no key itself.
 */

/** Prefix of the child's result line; the resolver's log lines share its stdout. */
export const RESULT_MARK = 'RESOLVED_KEY_RESULT ';

/** What a finished child process left behind. */
export interface ChildRun {
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
}

/** Payload of the marked line; `home` is the child's os.homedir(). */
export interface ChildResult {
  key: string;
  source: string | null;
  home?: string;
}

/**
 * Hide key values before child output reaches a test log.
 *
 * @param text - Text that may carry a key / 鍵を含みうる文字列
 * @returns The text with key values replaced, no lines removed / 鍵の値だけ伏せた文字列
 */
function redactKeys(text: string): string {
  return (
    text
      // A `key` field cut off mid-value is shorter than 64 digits but still secret.
      .replace(/("key"\s*:\s*")[0-9a-fA-F]+/g, '$1<redacted-key>')
      .replace(/[0-9a-fA-F]{64,}/g, '<redacted-key>')
  );
}

/**
 * Read the marked result line from a child run. Not the last line: the logger
 * writes asynchronously, so a log line can be flushed after the result.
 *
 * @param run - The finished child process / 終了した子プロセス
 * @returns The payload of the first marked line / 最初の目印の行の内容
 * @throws {Error} On abnormal exit, no marked line, or a marked line that is not
 * JSON; carries both streams, redacted / 異常終了・目印なし・JSON でないとき
 */
export function readChildResult(run: ChildRun): ChildResult {
  const fail = (reason: string): Error =>
    new Error(
      redactKeys(
        `${reason}\nexitCode: ${run.exitCode}\nsignal: ${run.signal}\n` +
          `--- stdout ---\n${run.stdout}\n--- stderr ---\n${run.stderr}`,
      ),
    );
  if (run.exitCode !== 0) throw fail('child exited abnormally');
  const line = run.stdout.split('\n').find((l) => l.startsWith(RESULT_MARK));
  if (!line) throw fail('no result line in child stdout');
  try {
    return JSON.parse(line.slice(RESULT_MARK.length));
  } catch {
    // The parser's message is dropped on purpose: it can quote part of the key.
    throw fail('result line is not JSON');
  }
}

/**
 * Run a script in a fresh Bun process and capture both streams.
 *
 * @param script - Source passed to `bun -e` / 子で実行するソース
 * @param env - The child's whole environment / 子の環境変数
 * @returns Exit status and output / 終了状態と出力
 */
export function spawnChild(script: string, env: Record<string, string | undefined>): ChildRun {
  // NOTE: No exit-code assertion here — it failed without showing the child's
  // output. readChildResult judges the exit code and reports both streams.
  const run = Bun.spawnSync([process.execPath, '-e', script], {
    env,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return {
    exitCode: run.exitCode,
    signal: run.signalCode ?? null,
    stdout: run.stdout.toString(),
    stderr: run.stderr.toString(),
  };
}
