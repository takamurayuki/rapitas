/**
 * process-kill/process-snapshot
 *
 * Takes the machine-wide process snapshot the backend decides kills from, and
 * logs why a read failed. Not responsible for deciding or performing kills.
 */
import { createLogger } from '../../../config/logger';
import './child-process-binding';
import { readTableSync, redactSecrets } from '../../../../scripts/process-kill/verified-kill.cjs';
import type { ProcessRow } from '../../../../scripts/process-kill/verified-kill.cjs';

const logger = createLogger('process-tree-kill');

/** Ceilings for the logged texts; the warning repeats every sampling interval. */
const MESSAGE_LIMIT = 500;
// Large enough that PowerShell's CLIXML header does not cut off the actual error.
const STDERR_LIMIT = 1_000;
const FAILURE_MESSAGE = '[process-tree-kill] snapshot enumeration failed';

/** One process from a system snapshot. */
export interface ProcessSnapshotEntry {
  pid: number;
  ppid: number;
  cmd: string;
  /** Creation time as UTC ticks (verified-kill.cjs unit); absent in old fixtures. */
  birth?: string;
  /** Executable name, e.g. `bun.exe`. */
  exe?: string;
  /** Same as `exe`; the name safe-kill-targets checks (Win32_Process.Name). */
  name?: string;
}

/** Fields of the warning logged when no snapshot could be taken. */
export interface SnapshotFailure {
  /** `spawn` covers launch errors, timeout and maxBuffer. */
  kind: 'spawn' | 'exit' | 'parse' | 'empty' | 'unknown';
  errorName: string | null;
  errorMessage: string | null;
  code: string | number | null;
  signal: string | null;
  status: number | null;
  stderrHead: string | null;
  /** Tells a truncated output from a missing one; the output itself is never logged. */
  stdoutLength: number | null;
  durationMs: number;
}

/** Collaborators of {@link listWindowsProcessSnapshot}, injectable for tests. */
export interface SnapshotDeps {
  read?: () => { rows: ProcessRow[] };
  warn?: (fields: SnapshotFailure, message: string) => void;
  now?: () => number;
}

/** Error attributes the table reader adds (scripts/process-kill/table/read.cjs). */
interface ReadErrorDetail {
  tableFailureKind?: 'spawn' | 'exit' | 'parse';
  code?: string | number;
  signal?: string | null;
  status?: number | null;
  stderr?: string;
  stdoutLength?: number;
}

// A JSON parse error quotes a piece of the input, which holds other processes'
// command lines. Cut from the first quote to the last, or to the end if unpaired.
function withoutQuotedInput(message: string): string {
  const first = message.search(/["']/);
  if (first < 0) return message;
  const last = Math.max(message.lastIndexOf('"'), message.lastIndexOf("'"));
  return `${message.slice(0, first)}"…"${last > first ? message.slice(last + 1) : ''}`;
}

// String() throws for values such as Object.create(null); logging must not.
function textOf(err: unknown): string {
  if (err instanceof Error) return err.message;
  try {
    return String(err);
  } catch {
    return '[unprintable]';
  }
}

// NOTE: Only picked fields are logged, never `err` itself: a spawnSync error
// carries `spawnargs` (the whole script). Mask before cutting, so a cut cannot
// leave part of a secret behind.
function describeFailure(err: unknown, durationMs: number): SnapshotFailure {
  const detail = (typeof err === 'object' && err !== null ? err : {}) as ReadErrorDetail;
  const message = textOf(err);
  const kind = detail.tableFailureKind ?? 'unknown';
  return {
    kind,
    errorName: err instanceof Error ? err.name : null,
    errorMessage: redactSecrets(kind === 'parse' ? withoutQuotedInput(message) : message).slice(
      0,
      MESSAGE_LIMIT,
    ),
    code: detail.code ?? null,
    signal: detail.signal ?? null,
    status: detail.status ?? null,
    stderrHead: detail.stderr ? redactSecrets(detail.stderr).slice(0, STDERR_LIMIT) : null,
    stdoutLength: detail.stdoutLength ?? null,
    durationMs,
  };
}

const EMPTY_FAILURE = {
  kind: 'empty',
  errorName: null,
  errorMessage: null,
  code: null,
  signal: null,
  status: null,
  stderrHead: null,
  stdoutLength: null,
} as const;

/**
 * Take a full process snapshot (pid / parent pid / command line) on Windows.
 *
 * @param deps - Reader, warning sink and clock for tests / テスト用の差し替え
 * @returns Snapshot entries, or [] when enumeration fails or yields nothing;
 *          both are logged at warn / 取得失敗時は空配列
 */
export function listWindowsProcessSnapshot(deps: SnapshotDeps = {}): ProcessSnapshotEntry[] {
  const read = deps.read ?? (() => readTableSync({ timeoutMs: 15_000 }));
  const warn = deps.warn ?? ((fields, message) => logger.warn(fields, message));
  const now = deps.now ?? Date.now;
  const startedAt = now();
  try {
    // NOTE: Now read through verified-kill.cjs so every entry carries birth
    // and exe; a kill decided from this snapshot can then be verified.
    const rows = read().rows.map((r) => ({
      pid: r.pid,
      ppid: r.ppid,
      cmd: r.cmd,
      birth: r.birth,
      exe: r.exe,
      ...(r.exe ? { name: r.exe } : {}),
    }));
    // A machine-wide table is never empty, so zero rows is a failed read too.
    if (rows.length === 0)
      warn({ ...EMPTY_FAILURE, durationMs: now() - startedAt }, FAILURE_MESSAGE);
    return rows;
  } catch (err) {
    warn(describeFailure(err, now() - startedAt), FAILURE_MESSAGE);
    return [];
  }
}
