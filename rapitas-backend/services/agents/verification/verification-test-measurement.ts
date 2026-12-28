/**
 * verification-test-measurement
 *
 * Runs one scoped test command with a machine-readable reporter attached and
 * reads back how many test CASES passed (Bun JUnit / Vitest JSON / node TAP).
 * Not responsible for choosing commands, judging pass/fail or triaging failures
 * — that stays in the verifier; this only adds the structured count.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { UNCOMPARABLE, type FailedNames } from './failed-item-names';
import {
  isNodeTestCommand,
  parseNodeTapFailures,
  parseNodeTapReport,
  withNodeReporter,
} from './node-test-runner';
import { parseNodeSuiteSummary } from './node-suite-summary';
import { isBunLoadError, isCount, readFailedNames, readReport } from './test-report-parsers';

export { parsePassedCount } from './test-report-parsers';

export type MeasuredRunner = 'bun' | 'vitest' | 'node';

/** Result shape of the verifier's command runner (structural, to avoid a cycle). */
export interface MeasuredCmdResult {
  code: number;
  stdout: string;
  stderr: string;
}

type RunCmd = (command: string, cwd: string, timeoutMs: number) => Promise<MeasuredCmdResult>;

/** One measured run; `unreadableReason` is set only for node runs without a count. */
interface MeasuredRun {
  res: MeasuredCmdResult;
  passedCount?: number;
  failedCount?: number;
  unreadableReason?: string;
  /** Failed test items; set only for a failed run whose report named some. */
  failedNames?: string[];
  /** Set on a failed run whose item names cannot be compared between versions. */
  ambiguousNames?: true;
  /** Set on a failed run with no item name that is not a confirmed Bun load error. */
  unnamedUnconfirmed?: true;
}

const REPORT_FILES: Record<MeasuredRunner, string> = {
  bun: 'report.xml',
  vitest: 'report.json',
  node: 'report.tap',
};

/**
 * Detect the runner of a scoped test command built by related-tests.ts.
 *
 * @param command - Shell command / 実行コマンド
 * @returns The runner, or null for commands whose report format is unknown / ランナー。不明なら null
 */
export function detectMeasuredRunner(command: string): MeasuredRunner | null {
  if (isNodeTestCommand(command)) return 'node';
  if (/^bun test\b/.test(command)) return 'bun';
  if (/\bvitest run\b/.test(command)) return 'vitest';
  return null;
}

/** Forward slashes keep the path valid inside a quoted shell argument on Windows too. */
function shellPath(p: string): string {
  return `"${p.replace(/\\/g, '/')}"`;
}

/**
 * Append the reporter flags that write the structured report to `outFile`.
 * The default console reporter stays on, so failure output is unchanged.
 *
 * @param command - Original test command / 元のコマンド
 * @param runner - Detected runner / ランナー
 * @param outFile - Report destination / レポート出力先
 * @returns Command with reporter flags / レポーター付きコマンド
 */
export function withReporter(command: string, runner: MeasuredRunner, outFile: string): string {
  if (runner === 'node') return withNodeReporter(command, outFile);
  return runner === 'bun'
    ? `${command} --reporter=junit --reporter-outfile=${shellPath(outFile)}`
    : `${command} --reporter=default --reporter=json --outputFile.json=${shellPath(outFile)}`;
}

/** Item names are only meaningful for a failed run. */
function named(
  res: MeasuredCmdResult,
  { names, ambiguous }: FailedNames,
): Pick<MeasuredRun, 'failedNames' | 'ambiguousNames' | 'unnamedUnconfirmed'> {
  if (res.code === 0) return {};
  if (ambiguous) {
    return { ...(names.length ? { failedNames: names } : {}), ambiguousNames: true };
  }
  return names.length ? { failedNames: names } : { unnamedUnconfirmed: true };
}

/**
 * Run a test command and measure its passed-case count. The report lives in a
 * per-run temp dir that is removed in `finally`, so concurrent runs never read
 * each other's output; a killed process can leave the OS temp dir behind only.
 *
 * @param command - Scoped test command / コマンド
 * @param cwd - Working directory / 実行ディレクトリ
 * @param timeoutMs - Timeout / タイムアウト
 * @param run - The verifier's command runner / コマンド実行器
 * @returns Raw result plus the count (undefined when not measurable); node runs
 *   without a count also say why / 実行結果と通過件数。node で読めない場合は理由つき
 */
export async function runMeasuredTest(
  command: string,
  cwd: string,
  timeoutMs: number,
  run: RunCmd,
): Promise<MeasuredRun> {
  const runner = detectMeasuredRunner(command);
  if (!runner) {
    // A project's own script takes no reporter; its console summary may still prove a count.
    const res = await run(command, cwd, timeoutMs);
    const passedCount = res.code === 0 ? parseNodeSuiteSummary(res.stdout) : undefined;
    return passedCount === undefined
      ? { res, ...named(res, UNCOMPARABLE) }
      : { res, passedCount, failedCount: 0 };
  }
  // Only node runs fail on a missing count, so only they carry the reason.
  const unread = (res: MeasuredCmdResult, reason: string): MeasuredRun =>
    runner === 'node'
      ? { res, unreadableReason: reason, ...named(res, UNCOMPARABLE) }
      : { res, ...named(res, UNCOMPARABLE) };
  let dir: string | undefined;
  try {
    dir = mkdtempSync(join(tmpdir(), 'rapitas-verify-test-'));
  } catch {
    // cannot measure; still run the gate
    return unread(await run(command, cwd, timeoutMs), 'no report directory could be created');
  }
  try {
    const outFile = join(dir, REPORT_FILES[runner]);
    const res = await run(withReporter(command, runner, outFile), cwd, timeoutMs);
    if (res.code === 124) return unread(res, 'the run timed out'); // the report is incomplete
    try {
      const raw = readFileSync(outFile, 'utf8');
      const args =
        command
          .replace(/^.*?(?:bun test|vitest run|node(?: --import \S+)* --test)\b/, '')
          .match(/"[^"]*"|[^\s]+/g) ?? [];
      // NOTE: Every runner flag (e.g. `--max-concurrency=2`, which the scoped
      // command always carries) is skipped, not just `--isolate`. Counting a
      // flag as a selected file voided the count on every real job (2026-11-28).
      const selected = args
        .map((arg) => arg.replace(/^"|"$/g, ''))
        .filter((arg) => !arg.startsWith('-'));
      if (runner === 'node') {
        if (selected.length !== 1) return unread(res, 'a TAP report covers one file only');
        const tap = parseNodeTapReport(raw, cwd, selected[0]!);
        const measured =
          'passed' in tap
            ? { res, passedCount: tap.passed, failedCount: tap.failed }
            : unread(res, tap.reason);
        return { ...measured, ...named(res, parseNodeTapFailures(raw, cwd, selected[0]!)) };
      }
      const report = readReport(runner, raw);
      const canonical = (file: string) => resolve(cwd, file.replace(/\\/g, '/'));
      const files = new Set(report?.files.map(canonical));
      const complete = selected.length > 0 && selected.every((file) => files.has(canonical(file)));
      return {
        res,
        passedCount: complete ? report?.passed : undefined,
        failedCount: complete ? report?.failed : undefined,
        ...named(res, readFailedNames(runner, raw, cwd, selected[0] ?? '')),
      };
    } catch {
      // A confirmed Bun load error has no item at all, so it compares as unnamed.
      if (runner === 'bun' && !existsSync(outFile) && isBunLoadError(res.stderr)) return { res };
      return unread(res, 'no report was written');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Sum passed counts of the parts that ran; undefined unless EVERY ran part has one.
 *
 * @param parts - Per-project checks / プロジェクトごとのチェック
 * @returns Total, or undefined when any ran part is unmeasured / 合計。欠測があれば undefined
 */
export function sumPassedCounts(
  parts: Array<{ ran: boolean; passedCount?: number }>,
): number | undefined {
  const ran = parts.filter((p) => p.ran);
  if (ran.length === 0 || ran.some((p) => !isCount(p.passedCount))) return undefined;
  const total = ran.reduce((s, p) => s + (p.passedCount as number), 0);
  return isCount(total) ? total : undefined;
}

/**
 * Run scoped test commands in order, measuring each; the total is undefined as soon as one is unmeasured.
 *
 * @param commands - Scoped test commands / コマンド群
 * @param cwd - Working directory / 実行ディレクトリ
 * @param timeoutMs - Per-command timeout / コマンドごとのタイムアウト
 * @param run - The verifier's command runner / コマンド実行器
 * @returns Per-command runs (same order) and the summed passed count / 結果と通過件数の合計
 */
export async function runMeasuredTests(
  commands: string[],
  cwd: string,
  timeoutMs: number,
  run: RunCmd,
): Promise<{
  runs: Array<{ command: string; res: MeasuredCmdResult; unreadableReason?: string }>;
  passedCount?: number;
  failedCount?: number;
  exitCode?: number;
}> {
  const runs: Array<{ command: string; res: MeasuredCmdResult; unreadableReason?: string }> = [];
  let passedCount: number | undefined = commands.length ? 0 : undefined;
  let failedCount: number | undefined = passedCount;
  for (const command of commands) {
    const m = await runMeasuredTest(command, cwd, timeoutMs, run);
    runs.push({ command, res: m.res, unreadableReason: m.unreadableReason });
    passedCount =
      passedCount === undefined || m.passedCount === undefined
        ? undefined
        : passedCount + m.passedCount;
    if (!isCount(passedCount)) passedCount = undefined;
    failedCount =
      failedCount === undefined || m.failedCount === undefined
        ? undefined
        : failedCount + m.failedCount;
  }
  // NOTE: the worst exit code of the runs; 0 only when every run exited 0.
  const exitCode = runs.length ? Math.max(...runs.map((r) => r.res.code)) : undefined;
  return { runs, passedCount, failedCount, exitCode };
}
