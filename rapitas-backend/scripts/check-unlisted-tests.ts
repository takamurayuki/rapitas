#!/usr/bin/env bun
/**
 * check-unlisted-tests
 *
 * `pretest:ci` entry point: walks the backend for test files and fails when one is
 * run by no required gate and is neither excluded nor part of the pinned baseline.
 * It never rewrites the baseline — regenerating it would be a way to silence it.
 *
 * Usage:
 *   bun scripts/check-unlisted-tests.ts                    # check (exit 1 on violation)
 *   bun scripts/check-unlisted-tests.ts --print-unlisted   # list tests in no manifest
 */

import { readdirSync, readFileSync } from 'fs';
import { join, resolve } from 'path';
import {
  BASELINE_ACTIVE_COUNT,
  BASELINE_DISABLED_SHA256,
  BASELINE_SHA256,
  MAX_EXCLUSIONS,
  findUnlistedTests,
  hasViolations,
  isTestFilePath,
  normalizePath,
  parseBaseline,
  type UnlistedInput,
  type UnlistedPins,
  type UnlistedReport,
} from './find-unlisted-tests';
import { parseGateManifest } from './gate-manifest-parser';

/** Gate lists, in the order of `UnlistedInput.manifests`. */
export const MANIFESTS = [
  'ci-gate-tests.txt',
  'route-regression-tests.txt',
  'sqlite-compat-tests.txt',
] as const;
const EXCLUSIONS_FILE = 'ci-gate-unlisted-exclusions.json';
const BASELINE_FILE = 'ci-gate-unlisted-baseline.txt';

// NOTE: Build output is skipped at the root only — src/generated and other nested
// directories of the same name exist, and a test added there must still be seen.
const SKIPPED_ROOT_DIRS = new Set(['generated', 'coverage']);
// NOTE: Mirrors bunfig.toml pathIgnorePatterns; find-unlisted-tests.test.ts pins the pair.
const IGNORED_PREFIX = 'tests/integration/';

const PINS: UnlistedPins = {
  baselineSha256: BASELINE_SHA256,
  baselineDisabledSha256: BASELINE_DISABLED_SHA256,
  baselineActiveCount: BASELINE_ACTIVE_COUNT,
  maxExclusions: MAX_EXCLUSIONS,
};

const HEADINGS: Record<keyof UnlistedReport, string> = {
  unlisted:
    'Test files no required gate runs. Add each to scripts/ci-gate-tests.txt, ' +
    `route-regression-tests.txt or sqlite-compat-tests.txt, or to scripts/${EXCLUSIONS_FILE} ` +
    'with a reason (and raise MAX_EXCLUSIONS):',
  staleExclusions: `Remove from ${EXCLUSIONS_FILE} — no such test file:`,
  staleBaseline:
    `Disable with a leading "-" in ${BASELINE_FILE}, lower BASELINE_ACTIVE_COUNT ` +
    'and update BASELINE_DISABLED_SHA256:',
  doubleBooked: `Listed in a manifest and also in ${EXCLUSIONS_FILE}:`,
  invalidExclusions: `Invalid entries in ${EXCLUSIONS_FILE}:`,
  pinMismatches: 'Pinned values in scripts/find-unlisted-tests.ts do not match:',
};

/**
 * Collects every test file `bun test` would discover under the backend root.
 *
 * @param rootDir - Backend root directory / バックエンドのルート
 * @returns Sorted root-relative paths with forward slashes / ソート済み相対パス
 * @throws {Error} When a directory cannot be read / ディレクトリを読めない場合
 */
export function collectTestFiles(rootDir: string): string[] {
  const found: string[] = [];
  const walk = (relative: string): void => {
    for (const entry of readdirSync(join(rootDir, relative), { withFileTypes: true })) {
      const path = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        // Dot directories are skipped as well: `bun test` does not scan them.
        const skipped =
          entry.name === 'node_modules' ||
          entry.name.startsWith('.') ||
          SKIPPED_ROOT_DIRS.has(path);
        if (!skipped) walk(path);
      } else if (isTestFilePath(path) && !path.startsWith(IGNORED_PREFIX)) {
        found.push(path);
      }
    }
  };
  walk('');
  return found.sort();
}

const readScript = (rootDir: string, name: string): string =>
  readFileSync(join(rootDir, 'scripts', name), 'utf-8');

const readManifests = (rootDir: string): string[][] =>
  MANIFESTS.map((name) => parseGateManifest(readScript(rootDir, name)));

/**
 * Reads everything the judgement needs from a backend tree. Shared with the
 * self-verifier's `unlisted-tests` check so both read the inputs the same way.
 *
 * @param rootDir - Backend root directory / バックエンドのルート
 * @param pins - Expected baseline hash, count and exclusion limit / 固定値
 * @returns Input for findUnlistedTests / 判定の入力
 * @throws {Error} When an input cannot be read or parsed / 入力を読めない・解析できない場合
 */
export function loadUnlistedInput(rootDir: string, pins: UnlistedPins = PINS): UnlistedInput {
  return {
    testFiles: collectTestFiles(rootDir),
    manifests: readManifests(rootDir),
    exclusions: JSON.parse(readScript(rootDir, EXCLUSIONS_FILE)) as unknown,
    baseline: parseBaseline(readScript(rootDir, BASELINE_FILE)),
    pins,
  };
}

/**
 * Runs the check against a backend tree and reports every violation.
 *
 * @param rootDir - Backend root directory / バックエンドのルート
 * @param pins - Expected baseline hash, count and exclusion limit / 固定値
 * @param log - Line sink / 出力先
 * @returns Exit code: 0 when clean, 1 on a violation or any read failure / 終了コード
 */
export function runCheck(
  rootDir: string,
  pins: UnlistedPins = PINS,
  log: (line: string) => void = console.log,
): number {
  let report: UnlistedReport;
  try {
    report = findUnlistedTests(loadUnlistedInput(rootDir, pins));
  } catch (err) {
    // An unreadable input must never pass as "nothing to report".
    log(`[check-unlisted-tests] FAILED: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  if (!hasViolations(report)) {
    log('[check-unlisted-tests] OK: every test file is listed, excluded or baselined');
    return 0;
  }
  for (const key of Object.keys(HEADINGS) as (keyof UnlistedReport)[]) {
    if (report[key].length === 0) continue;
    log(`[check-unlisted-tests] ${HEADINGS[key]}`);
    for (const line of report[key]) log(`  - ${line}`);
  }
  return 1;
}

// NOTE: Guard prevents the CLI from running when this file is imported by unit tests.
if (import.meta.main) {
  const rootDir = resolve(import.meta.dir, '..');
  if (process.argv.includes('--print-unlisted')) {
    const listed = new Set(readManifests(rootDir).flat().map(normalizePath));
    const unlisted = collectTestFiles(rootDir).filter((f) => !listed.has(f));
    for (const path of unlisted) console.log(path);
    console.error(`[check-unlisted-tests] ${unlisted.length} test file(s) in no manifest`);
  } else {
    process.exit(runCheck(rootDir));
  }
}
