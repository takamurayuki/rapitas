/**
 * real-run-watchdog
 *
 * Test-only diagnostics for the Linux CI hang of the real-run timing test (task
 * 1784): a separate shell process that prints where the test process stopped and
 * then FAILS the run once the cap passes. A separate process is required because
 * bun's own test timeout cannot fire while the event loop is blocked. Not product
 * code, and not a fix: the cause of the hang is still unidentified.
 *
 * NOTE: Lives under __tests__/ on purpose. It holds a direct `kill -9` of the
 * process that started it, and kill-path-coverage.test.ts scans product code
 * only; this is test code, not an exception to the product kill rules.
 */
import { spawn } from 'node:child_process';
import {
  appendFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const DEFAULT_REPORT_AT_SEC = [60, 120];
// Smallest margin above the 150 s sum of the two real tests' own limits, so an
// ordinary slow failure is still reported by bun first.
const DEFAULT_KILL_AT_SEC = 180;

// The parent is stopped only while /proc/<pid>/stat still shows the start time
// read at arm time, so a reused PID is never hit. Only bun processes and direct
// children are listed: other command lines on the runner stay out of the log.
const SCRIPT = `
pid=$1; start=$2; dir=$3; kill_at=$4; reports=" $5 "; deep=$6
start_of() { sed 's/.*) //' "/proc/$1/stat" 2>/dev/null | cut -d' ' -f20; }
# printf, not echo: dash's echo would expand backslashes found in command lines.
say() { printf '%s\n' "[watchdog] $*" >&2; }
# Which system calls the spinning main thread makes. Needs root (Yama lets only an
# ancestor read another process's calls), so CI runners only. -s 0 keeps buffer
# contents out of the log.
probe() {
  root=
  [ "$(id -u)" = 0 ] || root="sudo -n"
  say "mem $(grep -E '^(VmSize|VmRSS|Threads)' "/proc/$pid/status" 2>&1 | tr '\\n\\t' '  ')"
  say "io $(tr '\\n' ' ' 2>&1 < "/proc/$pid/io")"
  say "query-engine mappings: $(grep -c query_engine "/proc/$pid/maps" 2>&1)"
  for fd in $(ls "/proc/$pid/fd" 2>/dev/null | head -n 60); do
    say "fd $fd -> $(readlink "/proc/$pid/fd/$fd")"
  done
  for n in 1 2 3 4 5 6 7 8 9 10; do
    say "sample $n syscall=$($root cat "/proc/$pid/syscall" 2>&1) stack=$($root head -n 8 "/proc/$pid/stack" 2>&1 | tr '\\n' ' ')"
  done
  say "strace summary, 3s:"
  $root timeout -s INT 3 strace -f -c -p "$pid" 2>&1 | head -n 40 >&2
  say "strace calls with stacks, 1s:"
  $root timeout -s INT 1 strace -f -k -yy -s 0 -p "$pid" 2>&1 | head -n 150 >&2
  say "io $(tr '\\n' ' ' 2>&1 < "/proc/$pid/io")"
  say "deep probe done"
}
dump() {
  say "$1s stage: $(tail -n 1 "$dir/stage" 2>/dev/null)"
  for p in /proc/[0-9]*; do
    id=\${p#/proc/}
    # read is a builtin: no fork per process, so a crowded host stays quick.
    line=
    read -r line 2>/dev/null < "$p/stat"
    set -- \${line##*\\) }
    [ -n "$1" ] || continue
    # Skip this watcher and its subshells.
    [ "$id" != "$$" ] && [ "$2" != "$$" ] || continue
    # A zombie has no command line; only the watched run's own children matter.
    [ "$1" != Z ] || [ "$2" = "$pid" ] || continue
    cmd=$(tr '\\0' ' ' 2>/dev/null < "$p/cmdline" | cut -c1-200)
    case "$cmd" in *bun*) ;; *) [ "$2" = "$pid" ] || continue ;; esac
    say "proc pid=$id ppid=$2 state=$1 wchan=$(cat "$p/wchan" 2>/dev/null) cmd=$cmd"
  done
  for t in /proc/"$pid"/task/*; do
    name=$(cat "$t/comm" 2>/dev/null)
    set -- $(sed 's/.*) //' "$t/stat" 2>/dev/null)
    [ -n "$1" ] || continue
    say "thread tid=\${t##*/} name=$name state=$1 wchan=$(cat "$t/wchan" 2>/dev/null) utime=\${12} stime=\${13}"
  done
  # Once per run: the later reports stay short.
  if [ "$deep" = 1 ]; then
    deep=0
    probe
  fi
}
began=$(date +%s)
while [ ! -f "$dir/done" ] && [ "$(start_of "$pid")" = "$start" ]; do
  elapsed=$(( $(date +%s) - began ))
  for at in $reports; do
    if [ "$elapsed" -ge "$at" ]; then
      dump "$at"
      reports=$(echo "$reports" | sed "s/ $at / /")
    fi
  done
  if [ "$elapsed" -ge "$kill_at" ]; then
    dump "$kill_at"
    if [ ! -f "$dir/done" ] && [ "$(start_of "$pid")" = "$start" ]; then
      say "the test run did not finish within \${kill_at}s: failing it (SIGKILL pid=$pid)"
      kill -9 "$pid"
    fi
    break
  fi
  sleep 1
done
rm -rf "$dir"
`;

/** Values the shell watcher needs. */
export interface WatchdogTarget {
  pid: number;
  /** Field 22 of /proc/<pid>/stat, read when the watcher was armed. */
  startTime: string;
  /** Holds the `stage` and `done` files; the watcher removes it. */
  dir: string;
  reportAtSec: number[];
  killAtSec: number;
  /** Sample system calls once; uses `sudo -n`, so only for CI runners. */
  deep?: boolean;
}

/** Executable and arguments of the watcher. */
export interface WatchdogCommand {
  file: string;
  args: string[];
}

/** Options for armWatchdog; everything but the two caps exists for tests. */
export interface ArmOptions {
  reportAtSec?: number[];
  killAtSec?: number;
  /** Defaults to true only on GitHub Actions. */
  deep?: boolean;
  platform?: string;
  readStartTime?: () => string | null;
  spawnWatcher?: (command: WatchdogCommand) => void;
  write?: (text: string) => void;
}

/** Handle of an armed (or inactive) watchdog. */
export interface Watchdog {
  /** Writes the stage to stderr at once and keeps it for the watcher's report. */
  stage: (label: string) => void;
  /** Marks the run finished; the watcher exits by itself. Safe to call twice. */
  disarm: () => void;
}

/**
 * Reads the start time (field 22) out of a /proc stat line.
 *
 * @param stat - Content of /proc/<pid>/stat. / stat の内容
 * @returns The start time, or null when the line is not readable. / 開始時刻、読めなければ null
 */
export function parseStartTime(stat: string): string | null {
  // The process name may hold spaces and parentheses; fields resume after the last ')'.
  const close = stat.lastIndexOf(')');
  if (close < 0) return null;
  return (
    stat
      .slice(close + 1)
      .trim()
      .split(/\s+/)[19] ?? null
  );
}

/**
 * Builds the watcher command. Values travel as arguments, never as script text.
 *
 * @param target - What to watch and when to act. / 監視対象と時点
 * @returns Executable and arguments. / 実行ファイルと引数
 */
export function buildWatchdogCommand(target: WatchdogTarget): WatchdogCommand {
  return {
    file: '/bin/sh',
    args: [
      '-c',
      SCRIPT,
      'real-run-watchdog',
      String(target.pid),
      target.startTime,
      target.dir,
      String(target.killAtSec),
      target.reportAtSec.join(' '),
      target.deep ? '1' : '0',
    ],
  };
}

function ownStartTime(): string | null {
  try {
    return parseStartTime(readFileSync(`/proc/${process.pid}/stat`, 'utf8'));
  } catch {
    return null;
  }
}

// writeSync, not console: a blocked process must not keep the line buffered.
function writeStderr(text: string): void {
  writeSync(2, text);
}

function startWatcher(command: WatchdogCommand): void {
  const child = spawn(command.file, command.args, {
    detached: true,
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  // An async spawn failure; process.stderr does not throw into this handler.
  child.on('error', (err) => process.stderr.write(`[watchdog] not running: ${String(err)}\n`));
  // The watched run must be able to exit while the watcher is still polling.
  child.unref();
}

/**
 * Starts watching this process on Linux; elsewhere only the stage lines are written.
 * A failure to start is reported on stderr and never fails the test by itself.
 *
 * @param options - Report and kill times, plus test overrides. / 出力と停止の時点、テスト用の差し替え
 * @returns Handle to record stages and to disarm. / 段階の記録と解除を行うハンドル
 */
export function armWatchdog(options: ArmOptions = {}): Watchdog {
  const {
    reportAtSec = DEFAULT_REPORT_AT_SEC,
    killAtSec = DEFAULT_KILL_AT_SEC,
    deep = process.env.GITHUB_ACTIONS === 'true',
    platform = process.platform,
    readStartTime = ownStartTime,
    spawnWatcher = startWatcher,
    write = writeStderr,
  } = options;
  // Diagnostics must never fail the test: a full or closed stderr is ignored.
  const say = (text: string) => {
    try {
      write(`${text}\n`);
    } catch {
      // Nowhere left to report to.
    }
  };
  let dir: string | undefined;
  try {
    const startTime = platform === 'linux' ? readStartTime() : null;
    if (startTime !== null) {
      dir = mkdtempSync(join(tmpdir(), 'rapitas-watchdog-'));
      spawnWatcher(
        buildWatchdogCommand({ pid: process.pid, startTime, dir, reportAtSec, killAtSec, deep }),
      );
    } else if (platform === 'linux') {
      say('[watchdog] not running: start time unreadable');
    }
  } catch (err) {
    say(`[watchdog] not running: ${String(err)}`);
    // No watcher will remove the directory, so it goes here.
    try {
      if (dir) rmSync(dir, { recursive: true, force: true });
    } catch {
      // A leftover under the OS temp directory is harmless.
    }
    dir = undefined;
  }
  const record = (file: string, text: string) => {
    if (!dir) return;
    try {
      appendFileSync(join(dir, file), text);
    } catch {
      // The watcher already removed its directory: nothing left to tell it.
    }
  };
  return {
    stage: (label) => {
      say(`[real-run] stage: ${label}`);
      record('stage', `${label}\n`);
    },
    disarm: () => {
      if (!dir) return;
      try {
        writeFileSync(join(dir, 'done'), '');
      } catch {
        // Same as above: the watcher is gone.
      }
    },
  };
}
