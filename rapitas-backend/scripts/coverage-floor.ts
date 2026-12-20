/**
 * coverage-floor.ts
 *
 * Coverage-floor enforcement for CI test-suite gates (ADR-0002 Phase B).
 * Parses the lcov report written by `bun test --coverage` and fails the gate
 * when aggregate coverage falls below the floor declared in ci-gates.ts.
 * Not responsible for running tests or deciding when the floor applies —
 * run-gate.ts owns that (full-manifest runs only).
 * When lcov.info is missing it also prints diagnostics (the test process's
 * recorded cwd, the coverage dir listing) so the next CI failure is traceable.
 */

import * as fs from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import type { TestSuiteGate } from './ci-gates';

/**
 * Env var carrying the absolute dir where the test process records its cwd.
 * Only tests/setup/global-state-guard.ts reads it; scripts/ only passes it on,
 * so docs-drift's env scan does not demand an .env.example entry.
 */
export const TEST_CWD_RECORD_ENV = 'RAPITAS_TEST_CWD_RECORD';

/** One cwd observation written by the test process (preload) as `<pid>.json`. */
export interface TestCwdRecord {
  /** pid of the bun process that wrote the record */
  pid: number;
  /** process.cwd() at the time of writing */
  cwd: string;
  /** Writer: 'chdir' = a successful process.chdir, 'exit' = exit hook ran */
  source: 'afterEach' | 'exit' | 'chdir';
  /** ISO timestamp */
  recordedAt: string;
}

/** Max coverage-dir entries listed in diagnostics, to keep CI logs bounded. */
const MAX_LISTED_ENTRIES = 50;
const DIAG = '[run-gate] diagnostics:';

/**
 * Writes a cwd record as `<dir>/<pid>.json`, owner-only, overwriting on purpose
 * (one pid writes many times). Never throws — diagnostic only, outcomes unaffected.
 *
 * @param dir - Absolute record dir from TEST_CWD_RECORD_ENV / 記録先フォルダ
 * @param record - Observation to persist / 書き込む記録
 */
export function writeTestCwdRecord(dir: string, record: TestCwdRecord): void {
  try {
    fs.writeFileSync(join(dir, `${record.pid}.json`), JSON.stringify(record), { mode: 0o600 });
  } catch {
    // NOTE: Record dir may already be cleaned up (orphaned grandchild); ignore.
  }
}

/**
 * Reads every `*.json` record in the dir, reporting unparsable ones instead of throwing.
 *
 * @param dir - Record dir / 記録先フォルダ
 * @returns One entry per json file, with either the record or a read/parse error
 * @throws {Error} When the dir itself cannot be listed / フォルダが読めない場合
 */
export function readTestCwdRecords(
  dir: string,
): Array<{ file: string; record?: TestCwdRecord; error?: string }> {
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((file) => {
      try {
        const record = JSON.parse(fs.readFileSync(join(dir, file), 'utf-8')) as TestCwdRecord;
        return { file, record };
      } catch (err) {
        return { file, error: err instanceof Error ? err.message : String(err) };
      }
    });
}

/**
 * Creates a fresh record dir for one gate run (outside coverage/, which is itself
 * a suspect of disappearing) plus the env to hand to the test subprocess.
 *
 * @returns The dir (null if it could not be created), env overlay, and an idempotent cleanup
 */
export function prepareTestCwdRecord(): {
  dir: string | null;
  env: Record<string, string>;
  cleanup: () => void;
} {
  let dir: string;
  try {
    dir = fs.mkdtempSync(join(tmpdir(), 'rapitas-gate-cwd-'));
  } catch {
    return { dir: null, env: {}, cleanup: () => {} };
  }
  return {
    dir,
    env: { [TEST_CWD_RECORD_ENV]: dir },
    cleanup: () => {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // NOTE: Best effort — OS tmp cleanup reclaims a leftover dir.
      }
    },
  };
}

/** Formats the test-process cwd lines from the record dir. */
function describeTestCwd(
  backendDir: string,
  cwdRecord: { dir: string; pid?: number } | undefined,
): string[] {
  if (!cwdRecord) return [`${DIAG} test process cwd: unknown (no record dir passed)`];
  let entries: ReturnType<typeof readTestCwdRecords>;
  try {
    entries = readTestCwdRecords(cwdRecord.dir);
  } catch (err) {
    return [`${DIAG} test process cwd: unknown (cannot read ${cwdRecord.dir}: ${String(err)})`];
  }
  if (entries.length === 0) {
    return [`${DIAG} test process cwd: unknown (no record in ${cwdRecord.dir})`];
  }
  const lines: string[] = [];
  const own = entries.filter((e) => e.file === `${cwdRecord.pid}.json`);
  if (cwdRecord.pid !== undefined && own.length === 0) {
    // NOTE: Windows shims can make the spawned pid differ from the bun pid; show all.
    lines.push(`${DIAG} no record for pid ${cwdRecord.pid}; listing all records`);
  }
  for (const e of own.length > 0 ? own : entries) {
    if (!e.record) {
      lines.push(`${DIAG} test cwd record ${e.file}: unreadable (${e.error})`);
      continue;
    }
    const r = e.record;
    lines.push(
      `${DIAG} test process cwd (pid ${r.pid}, source ${r.source}, at ${r.recordedAt}): ${r.cwd}`,
    );
    if (resolve(r.cwd) !== resolve(backendDir)) {
      const moved = join(r.cwd, 'coverage', 'lcov.info');
      lines.push(
        `${DIAG} lcov under test cwd ${moved}: ${fs.existsSync(moved) ? 'present' : 'absent'}`,
      );
    }
  }
  return lines;
}

/** Formats the coverage dir presence and listing lines. */
function describeCoverageDir(coverageDir: string): string[] {
  if (!fs.existsSync(coverageDir)) return [`${DIAG} coverage dir: absent (${coverageDir})`];
  const names = fs.readdirSync(coverageDir).sort();
  const lines = [`${DIAG} coverage dir: present (${coverageDir}), ${names.length} entries`];
  for (const name of names.slice(0, MAX_LISTED_ENTRIES)) {
    try {
      const st = fs.statSync(join(coverageDir, name));
      lines.push(`${DIAG}   ${name} size=${st.size} mtime=${st.mtime.toISOString()}`);
    } catch (err) {
      lines.push(`${DIAG}   ${name} (stat failed: ${String(err)})`);
    }
  }
  if (names.length > MAX_LISTED_ENTRIES) {
    lines.push(`${DIAG}   ... ${names.length - MAX_LISTED_ENTRIES} more`);
  }
  return lines;
}

/**
 * Builds the diagnostic lines printed when lcov.info is missing: the test
 * process's recorded cwd (and whether lcov landed under it) and the coverage
 * dir listing. Never throws.
 *
 * @param backendDir - Backend root the gate expected lcov under / バックエンドルート
 * @param cwdRecord - Record dir and spawned pid, if the gate passed one / 記録先と子 pid
 * @returns Lines to print, each prefixed with `[run-gate] diagnostics:`
 */
export function formatLcovMissingDiagnostics(
  backendDir: string,
  cwdRecord?: { dir: string; pid?: number },
): string[] {
  const lines: string[] = [];
  for (const part of [
    () => [`${DIAG} gate process cwd: ${process.cwd()}`],
    () => describeTestCwd(backendDir, cwdRecord),
    () => describeCoverageDir(resolve(backendDir, 'coverage')),
  ]) {
    try {
      lines.push(...part());
    } catch (err) {
      lines.push(`${DIAG} failed: ${String(err)}`);
    }
  }
  return lines;
}

/** Aggregate line/function totals summed across every SF record in an lcov file. */
export interface LcovTotals {
  linesFound: number;
  linesHit: number;
  functionsFound: number;
  functionsHit: number;
}

/**
 * Sums LF/LH/FNF/FNH counters across all file records of an lcov report.
 * Pure function exported for unit testing.
 *
 * @param lcovText - Raw contents of an lcov.info file / lcov.info の生テキスト
 * @returns Aggregate totals across all files in the report
 */
export function parseLcovTotals(lcovText: string): LcovTotals {
  const totals: LcovTotals = { linesFound: 0, linesHit: 0, functionsFound: 0, functionsHit: 0 };
  for (const line of lcovText.split('\n')) {
    if (line.startsWith('LF:')) totals.linesFound += Number(line.slice(3)) || 0;
    else if (line.startsWith('LH:')) totals.linesHit += Number(line.slice(3)) || 0;
    else if (line.startsWith('FNF:')) totals.functionsFound += Number(line.slice(4)) || 0;
    else if (line.startsWith('FNH:')) totals.functionsHit += Number(line.slice(4)) || 0;
  }
  return totals;
}

/**
 * Compares aggregate lcov totals against a gate's coverage floor.
 * Pure function exported for unit testing.
 *
 * Zero-denominator totals compute as 0% — an empty lcov report must FAIL a
 * positive floor, not pass it (an empty report means coverage never ran).
 *
 * @param totals - Aggregate totals from parseLcovTotals / lcov 集計値
 * @param floor - Minimum percentages from the gate definition / ゲート定義のフロア
 * @returns Pass/fail plus the computed percentages for reporting
 */
export function checkCoverageFloor(
  totals: LcovTotals,
  floor: { linesPct: number; functionsPct: number },
): { ok: boolean; linesPct: number; functionsPct: number } {
  const linesPct = totals.linesFound > 0 ? (totals.linesHit / totals.linesFound) * 100 : 0;
  const functionsPct =
    totals.functionsFound > 0 ? (totals.functionsHit / totals.functionsFound) * 100 : 0;
  return {
    ok: linesPct >= floor.linesPct && functionsPct >= floor.functionsPct,
    linesPct,
    functionsPct,
  };
}

/**
 * Enforces a gate's coverage floor from the lcov report written by the test run.
 *
 * A missing lcov.info is a hard failure, not a skip: it means '--coverage' was
 * silently disabled again (e.g. the bunfig `coverage = false` override that
 * killed measurement for months, fixed 2026-07-16) — exactly the regression
 * this guard exists to catch.
 *
 * @param gate - Gate whose coverageFloor to enforce / フロアを強制するゲート
 * @param backendDir - Backend root the coverage dir is relative to / バックエンドルート
 * @param cwdRecord - Test-process cwd record dir and spawned pid, for diagnostics / 診断用の記録先
 * @returns 0 when the floor is met, 1 otherwise
 */
export function enforceCoverageFloor(
  gate: TestSuiteGate,
  backendDir: string,
  cwdRecord?: { dir: string; pid?: number },
): number {
  const floor = gate.coverageFloor;
  if (!floor) return 0;

  // NOTE: Path mirrors bunfig.toml's coverageDir = "coverage" + lcov reporter.
  const lcovPath = resolve(backendDir, 'coverage', 'lcov.info');
  let lcovText: string;
  try {
    lcovText = fs.readFileSync(lcovPath, 'utf-8');
  } catch {
    console.error(
      `[run-gate] Coverage floor is configured but ${lcovPath} was not written. ` +
        `Coverage measurement is broken (is '--coverage' in the gate args? does bunfig disable it?). ` +
        `Failing the gate to prevent a false green.`,
    );
    // NOTE: Diagnostics never throw, so the hard failure below is unconditional.
    for (const line of formatLcovMissingDiagnostics(backendDir, cwdRecord)) console.error(line);
    return 1;
  }

  const result = checkCoverageFloor(parseLcovTotals(lcovText), floor);
  const summary =
    `lines ${result.linesPct.toFixed(2)}% (floor ${floor.linesPct}%), ` +
    `functions ${result.functionsPct.toFixed(2)}% (floor ${floor.functionsPct}%)`;

  if (!result.ok) {
    console.error(`[run-gate] Coverage floor NOT met: ${summary}`);
    console.error(
      '[run-gate] Per ADR-0002: add tests for the affected module — do not lower the floor.',
    );
    return 1;
  }

  console.log(`[run-gate] Coverage floor met: ${summary}`);
  return 0;
}
