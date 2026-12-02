/**
 * global-state-guard.ts
 *
 * Detects global state leaks between tests by snapshotting watched globals
 * before each test and comparing after. Emits console.warn on diff — never throws,
 * so existing test pass/fail status is unaffected.
 *
 * This file is registered as a preload in bunfig.toml and applies to all test files.
 * Pure functions (takeSnapshot, diffSnapshots, formatLeakWarnings) are exported
 * for unit testing independent of the preload side-effects.
 *
 * When run-gate passes TEST_CWD_RECORD_ENV, it also records this process's cwd
 * after every successful process.chdir (so the last record is the final cwd, even
 * for a chdir in the last afterAll), on change after each test, and at exit — the
 * exit hook does not fire under bun 1.3.13. A missing lcov.info can then be traced
 * to a test that left the cwd elsewhere. Recording never alters results.
 */

import { beforeEach, afterEach } from 'bun:test';
import { TEST_CWD_RECORD_ENV, writeTestCwdRecord } from '../../scripts/coverage-floor';

/** Prefix used in all warning messages so CI logs can be grepped reliably. */
const WARN_PREFIX = '[global-state-guard]';

/** Global function keys on `global`/`globalThis` monitored for reference changes. */
const WATCHED_FUNCTION_KEYS = ['fetch', 'setTimeout', 'setInterval'] as const;
type WatchedFunctionKey = (typeof WATCHED_FUNCTION_KEYS)[number];

/** Snapshot of watched global function references and process.exit. */
export type FunctionSnapshot = Record<WatchedFunctionKey, unknown> & {
  processExit: unknown;
};

/** Shallow copy of process.env at a point in time. */
export type EnvSnapshot = Record<string, string | undefined>;

/** Combined snapshot of all watched global state. */
export type GlobalSnapshot = {
  /** Function references for watched globals */
  functions: FunctionSnapshot;
  /** Shallow copy of process.env */
  env: EnvSnapshot;
};

/** Describes a single detected state change between two snapshots. */
export type SnapshotDiff = {
  /** Human-readable key identifying what changed */
  key: string;
  /** Category of the change */
  kind: 'function_changed' | 'env_added' | 'env_removed' | 'env_changed';
  /** State before the test ran */
  before: unknown;
  /** State after the test ran */
  after: unknown;
};

/**
 * Captures the current state of watched globals.
 *
 * @returns Snapshot of global function references and process.env / グローバル状態のスナップショット
 */
export function takeSnapshot(): GlobalSnapshot {
  return {
    functions: {
      fetch: globalThis.fetch,
      setTimeout: global.setTimeout,
      setInterval: global.setInterval,
      processExit: process.exit,
    },
    env: { ...process.env } as EnvSnapshot,
  };
}

/**
 * Compares two snapshots and returns all detected differences.
 *
 * - Function references are compared by identity (===).
 * - process.env entries are compared by value, distinguishing add/remove/change.
 * - Keys that were undefined in both snapshots are silently skipped.
 *
 * @param before - Snapshot taken before the test / テスト前のスナップショット
 * @param after - Snapshot taken after the test / テスト後のスナップショット
 * @returns Array of differences; empty when no state leaked
 */
export function diffSnapshots(before: GlobalSnapshot, after: GlobalSnapshot): SnapshotDiff[] {
  const diffs: SnapshotDiff[] = [];

  // Compare watched function references.
  for (const key of WATCHED_FUNCTION_KEYS) {
    const bVal = before.functions[key];
    const aVal = after.functions[key];
    if (bVal === undefined && aVal === undefined) continue;
    if (bVal !== aVal) {
      diffs.push({ key, kind: 'function_changed', before: bVal, after: aVal });
    }
  }

  // process.exit lives on `process`, not `global`, so check separately.
  const exitBefore = before.functions.processExit;
  const exitAfter = after.functions.processExit;
  if (!(exitBefore === undefined && exitAfter === undefined) && exitBefore !== exitAfter) {
    diffs.push({
      key: 'process.exit',
      kind: 'function_changed',
      before: exitBefore,
      after: exitAfter,
    });
  }

  // Compare process.env: additions, removals, and value changes.
  const allEnvKeys = Array.from(new Set([...Object.keys(before.env), ...Object.keys(after.env)]));
  for (const key of allEnvKeys) {
    const bVal = before.env[key];
    const aVal = after.env[key];
    if (bVal === aVal) continue;

    if (bVal === undefined) {
      diffs.push({ key: `process.env.${key}`, kind: 'env_added', before: bVal, after: aVal });
    } else if (aVal === undefined) {
      diffs.push({ key: `process.env.${key}`, kind: 'env_removed', before: bVal, after: aVal });
    } else {
      diffs.push({ key: `process.env.${key}`, kind: 'env_changed', before: bVal, after: aVal });
    }
  }

  return diffs;
}

/**
 * Formats diff entries into human-readable warning strings.
 *
 * @param diffs - Detected state changes / 検出された状態差分
 * @param testLabel - Optional label identifying the test context / テストコンテキストの識別ラベル（省略可）
 * @returns Array of warning strings, one per diff entry
 */
export function formatLeakWarnings(diffs: SnapshotDiff[], testLabel?: string): string[] {
  const kindLabel: Record<SnapshotDiff['kind'], string> = {
    function_changed: 'reference changed',
    env_added: 'added',
    env_removed: 'removed',
    env_changed: 'value changed',
  };
  return diffs.map((d) => {
    const context = testLabel ? ` in [${testLabel}]` : '';
    return `${WARN_PREFIX} "${d.key}" ${kindLabel[d.kind]}${context}`;
  });
}

/**
 * Records this process's cwd into the run-gate record dir, if one was passed.
 * afterEach writes only when the cwd differs from the last write; chdir and exit always write.
 * Never throws (process.cwd() itself throws once the cwd dir is deleted).
 *
 * @param source - Hook doing the recording / 記録したフック
 * @param lastRecorded - cwd from the previous write, or null / 前回書いた cwd
 * @returns The cwd now on record (unchanged on skip or failure) / 記録済みの cwd
 */
export function recordTestCwd(
  source: 'afterEach' | 'exit' | 'chdir',
  lastRecorded: string | null,
): string | null {
  try {
    const dir = process.env[TEST_CWD_RECORD_ENV];
    if (!dir) return lastRecorded;
    const cwd = process.cwd();
    if (source === 'afterEach' && cwd === lastRecorded) return lastRecorded;
    const recordedAt = new Date().toISOString();
    writeTestCwdRecord(dir, { pid: process.pid, cwd, source, recordedAt });
    return cwd;
  } catch {
    return lastRecorded;
  }
}

/**
 * Wraps a chdir function so `onChanged` runs after every successful call.
 * Errors from `original` propagate unchanged (the cwd did not move, so nothing
 * is recorded); errors from `onChanged` are swallowed so observation never
 * changes a test's behaviour.
 *
 * @param original - The real chdir / 元の chdir
 * @param onChanged - Called after a successful chdir / 成功後に呼ぶ記録処理
 * @returns A chdir with the same contract plus the notification / 通知付きの chdir
 */
export function wrapChdir(
  original: (directory: string) => void,
  onChanged: () => void,
): (directory: string) => void {
  return (directory: string) => {
    original(directory);
    try {
      onChanged();
    } catch {
      // NOTE: Recording is diagnostic only; never let it fail a test's chdir.
    }
  };
}

// ---------------------------------------------------------------------------
// Preload side-effect: register global beforeEach/afterEach hooks.
// These hooks are observation-only — they never throw or alter test results.
// ---------------------------------------------------------------------------

let snapshot: GlobalSnapshot | null = null;
let lastRecordedCwd: string | null = null;

// NOTE: --isolate re-evaluates this preload per test file but `process` is shared,
// so a mark on it keeps the exit hook registered exactly once per process.
const EXIT_HOOK_MARK = Symbol.for('rapitas.testCwdRecordExitHook');
const markedProcess = process as unknown as Record<symbol, boolean | undefined>;
if (!markedProcess[EXIT_HOOK_MARK]) {
  markedProcess[EXIT_HOOK_MARK] = true;
  process.on('exit', () => {
    recordTestCwd('exit', null);
  });
}

// NOTE: process.chdir is the only JS path that moves the cwd, so recording after each
// successful call makes the last record the final cwd regardless of hook order
// (a chdir in the last afterAll runs after every afterEach, and exit never fires).
// Wrapped once per process for the same --isolate reason as the exit hook.
const CHDIR_WRAP_MARK = Symbol.for('rapitas.testCwdChdirWrap');
if (!markedProcess[CHDIR_WRAP_MARK]) {
  markedProcess[CHDIR_WRAP_MARK] = true;
  const wrapped = wrapChdir(process.chdir.bind(process), () => {
    lastRecordedCwd = recordTestCwd('chdir', lastRecordedCwd);
  });
  try {
    process.chdir = wrapped;
  } catch {
    Object.defineProperty(process, 'chdir', { value: wrapped, configurable: true, writable: true });
  }
}

beforeEach(() => {
  snapshot = takeSnapshot();
});

afterEach(() => {
  lastRecordedCwd = recordTestCwd('afterEach', lastRecordedCwd);
  if (snapshot === null) return;
  const after = takeSnapshot();
  const diffs = diffSnapshots(snapshot, after);
  for (const warning of formatLeakWarnings(diffs)) {
    console.warn(warning);
  }
  snapshot = null;
});
