/**
 * test-file-timing
 *
 * Runs the scoped test commands of one project and, when a `bun test` run is
 * stopped by the time limit, reports which test files used the time. Only adds
 * evidence: it never changes a verdict, an exit code or a count, and vitest /
 * node commands run exactly as before.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, relative, resolve } from 'node:path';
import { spawnQuiet } from '../quiet-verification';
import { isShellSafePath } from '../shell-safe-path';
import { MAX_DETAIL_CHARS, type VerificationCheck } from '../verification-check-types';
import { detectMeasuredRunner, runMeasuredTests } from '../verification-test-measurement';
import { runCmd, type CmdResult } from '../verify-command-runner';

const PRELOAD_SCRIPT = resolve(import.meta.dir, 'test-file-timing-preload.ts');
const MAX_ROWS = 5;
const MAX_PATH_CHARS = 100;

/** Runs one test command with an explicit env. */
export type TimedRun = (
  command: string,
  cwd: string,
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
) => Promise<CmdResult>;

// NOTE: heavy: true keeps the scoped test runs in the heavy-command lane. runCmd
// takes no env, so it is passed through the spawn override.
const runWithEnv: TimedRun = (command, cwd, timeoutMs, env) =>
  runCmd(command, cwd, {
    timeoutMs,
    heavy: true,
    spawn: (line, options) => spawnQuiet(line, { ...options, env }),
  });

/**
 * The `--preload` argument for the timing script.
 *
 * @param script - Absolute script path / preload の絶対パス
 * @returns The argument, or null when the script is missing (compiled builds) or
 *   cannot be quoted safely — a bad preload would fail every test / 付けられなければ null
 */
export function preloadArgument(script: string = PRELOAD_SCRIPT): string | null {
  const path = script.replace(/\\/g, '/');
  // The drive colon is not in the shell-safe set but is harmless inside quotes.
  if (!existsSync(path) || !isShellSafePath(path.replace(/^[A-Za-z]:/, ''))) return null;
  // `=` plus quotes keeps a path with spaces a single argument.
  return `--preload="${path}"`;
}

/** Timing lines written before the runner returned; half-written lines are skipped. */
function parseEntries(raw: string, endedAt: number): Array<{ file: string; at: number }> {
  const entries: Array<{ file: string; at: number }> = [];
  for (const line of raw.split('\n')) {
    let value: { file?: unknown; at?: unknown } | null;
    try {
      value = JSON.parse(line) as { file?: unknown; at?: unknown } | null;
    } catch {
      continue; // the kill can leave a half-written line
    }
    const { file, at } = value ?? {};
    if (typeof file !== 'string' || typeof at !== 'number') continue;
    // The tree is stopped asynchronously, so the child may append after the timeout.
    if (at > endedAt || entries[entries.length - 1]?.file === file) continue;
    entries.push({ file, at });
  }
  return entries;
}

function heading(cwd: string, timeoutMs: number): string {
  return `時間のかかったテストファイル（${basename(cwd)}、上限 ${timeoutMs / 1000} 秒で打ち切り）:`;
}

function unavailable(cwd: string, reason: string): string {
  return `ファイル別の時間は取得できませんでした（${basename(cwd)}: ${reason}）`;
}

/**
 * The slowest files of a stopped run, at most five, always including the one
 * that was still running.
 *
 * @param raw - Contents of the timing file / 計時ファイルの内容
 * @param cwd - Directory the command ran in / 実行ディレクトリ
 * @param endedAt - Epoch ms when the runner returned / 実行器が戻った時刻
 * @param timeoutMs - The cap that stopped the run / 打ち切りの上限
 * @returns Note for the check details / details に残す記録
 */
export function formatTimingNote(
  raw: string,
  cwd: string,
  endedAt: number,
  timeoutMs: number,
): string {
  const entries = parseEntries(raw, endedAt);
  if (entries.length === 0) return unavailable(cwd, '記録がありません');
  // A file's time ends where the next one starts; the last one was still running.
  const timed = entries.map(({ file, at }, i) => ({
    file,
    ms: (entries[i + 1]?.at ?? endedAt) - at,
    running: i === entries.length - 1,
  }));
  const ranked = [...timed].sort((a, b) => b.ms - a.ms);
  let top = ranked.slice(0, MAX_ROWS);
  if (!top.some((row) => row.running)) {
    top = [...ranked.slice(0, MAX_ROWS - 1), timed[timed.length - 1]!];
  }
  const rows = top.map(({ file, ms, running }) => {
    const path = relative(cwd, file).replace(/\\/g, '/');
    const shown = path.length > MAX_PATH_CHARS ? `...${path.slice(-(MAX_PATH_CHARS - 3))}` : path;
    return `- ${shown}: ${(ms / 1000).toFixed(1)}s${running ? '（実行中）' : ''}`;
  });
  return [heading(cwd, timeoutMs), ...rows].join('\n');
}

/** Runs one command; `onTimeout` receives the note only when a bun run timed out. */
async function runOne(
  command: string,
  cwd: string,
  timeoutMs: number,
  run: TimedRun,
  onTimeout: (note: string) => void,
): Promise<CmdResult> {
  if (detectMeasuredRunner(command) !== 'bun') return run(command, cwd, timeoutMs, process.env);
  const preload = preloadArgument();
  let dir: string | undefined;
  let reason = 'preload を指定できません';
  try {
    if (preload) dir = mkdtempSync(join(tmpdir(), 'rapitas-test-timing-'));
  } catch (err) {
    reason = `一時ディレクトリを作成できません: ${err instanceof Error ? err.message : String(err)}`;
  }
  const target = dir ? join(dir, 'timing.ndjson') : undefined;
  try {
    const res = target
      ? await run(`${command} ${preload}`, cwd, timeoutMs, {
          ...process.env,
          RAPITAS_TEST_TIMING_FILE: target,
        })
      : await run(command, cwd, timeoutMs, process.env);
    if (res.code !== 124) return res;
    const endedAt = Date.now();
    let note: string;
    try {
      note = target
        ? formatTimingNote(readFileSync(target, 'utf8'), cwd, endedAt, timeoutMs)
        : unavailable(cwd, reason);
    } catch (err) {
      note = unavailable(cwd, err instanceof Error ? err.message : String(err));
    }
    onTimeout(note);
    return res;
  } finally {
    try {
      if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch {
      // A child still being killed can hold the file; the OS temp dir keeps it.
    }
  }
}

/**
 * Runs the scoped test commands with counting and, for bun, per-file timing.
 *
 * @param commands - Scoped test commands / コマンド群
 * @param cwd - Project directory / 実行ディレクトリ
 * @param options - Per-command cap and a runner override for tests / 上限とテスト用の実行器
 * @returns Measured runs, one failure text per non-zero command, and the timing
 *   note when a bun command timed out / 計測結果・失敗文・時間切れの記録
 */
export async function runTimedTests(
  commands: string[],
  cwd: string,
  options: { timeoutMs: number; run?: TimedRun },
) {
  const { timeoutMs, run = runWithEnv } = options;
  const notes: string[] = [];
  const measured = await runMeasuredTests(commands, cwd, timeoutMs, (command, dir, ms) =>
    runOne(command, dir, ms, run, (note) => notes.push(note)),
  );
  const failures: string[] = [];
  for (const { command, res } of measured.runs) {
    if (res.code === 0) continue;
    const detail =
      res.code === 124
        ? `timed out after ${timeoutMs / 1000}s`
        : (res.stdout || res.stderr).slice(-MAX_DETAIL_CHARS);
    failures.push(`${command} failed:\n${detail}`);
  }
  return { measured, failures, timingNote: notes.length > 0 ? notes.join('\n\n') : undefined };
}

/**
 * Puts the timing note first in `details`, so truncation and triage cannot drop it.
 *
 * @param check - Finished test check / 組み立て済みの test 検査
 * @param note - Timing note, if a run timed out / 時間切れの記録
 * @returns The same check without a note, else a copy carrying it / 記録を付けた検査
 */
export function attachTiming(
  check: VerificationCheck,
  note: string | undefined,
): VerificationCheck {
  if (!note) return check;
  return {
    ...check,
    timingNote: note,
    details: `${note}\n\n${check.details}`.slice(0, MAX_DETAIL_CHARS),
  };
}
