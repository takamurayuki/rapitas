/**
 * find-unlisted-tests
 *
 * Decides which backend test files no required gate runs and nothing accounts for
 * (the reverse of the manifest drift check in run-gate.ts), and holds the pins that
 * keep the pre-existing backlog from growing. Pure: file access lives in
 * check-unlisted-tests.ts.
 */

import { createHash } from 'crypto';

/**
 * sha256 over every baseline entry, disabled ones included.
 * NOTE: Do not change this to admit a new test — register the test in a manifest
 * or in ci-gate-unlisted-exclusions.json instead.
 */
export const BASELINE_SHA256 = '4fb7d4112c1c9056770b46ee3335273455a7bd25432e372da3faa83bb76fce3e';

/**
 * sha256 over the disabled entries only (initially none). Update it when disabling a line.
 * NOTE: The hash above and the active count both survive swapping which lines are
 * disabled, so this pin is what stops a retired line from being switched back on.
 */
export const BASELINE_DISABLED_SHA256 =
  '06fdd2ad37090b578f9d2af0f8299eb134100c549a8e002a820dfe4e71565174';

/** Active baseline entries. Lower it in the same commit that disables a line with '-'. */
export const BASELINE_ACTIVE_COUNT = 2171;

/** Upper bound for ci-gate-unlisted-exclusions.json; raising it is an explicit, reviewed edit. */
export const MAX_EXCLUSIONS = 0;

// NOTE: The names `bun test` discovers; a narrower set would let a *.spec.ts slip past.
const TEST_FILE_PATTERN = /[._](test|spec)\.(ts|tsx|js|jsx|mjs|cjs)$/;

const EXCLUSION_KINDS: readonly unknown[] = ['deferred', 'known-failing'];

/** Parsed baseline manifest. */
export type Baseline = {
  /** Every entry in file order, disabled ones included (the hashed set). */
  readonly all: readonly string[];
  /** Entries that still excuse their file (not prefixed with '-'). */
  readonly active: readonly string[];
  /** Entries retired with a leading '-', in file order. */
  readonly disabled: readonly string[];
};

/** Values the committed data files are held to. */
export type UnlistedPins = {
  readonly baselineSha256: string;
  readonly baselineDisabledSha256: string;
  readonly baselineActiveCount: number;
  readonly maxExclusions: number;
};

/** Inputs of one check run. Paths are relative to rapitas-backend/. */
export type UnlistedInput = {
  readonly testFiles: readonly string[];
  readonly manifests: readonly (readonly string[])[];
  /** Parsed JSON of the exclusion file — validated here, so deliberately unknown. */
  readonly exclusions: unknown;
  readonly baseline: Baseline;
  readonly pins: UnlistedPins;
};

/** Violations by kind; all arrays empty means the check passes. */
export type UnlistedReport = {
  readonly unlisted: string[];
  readonly staleExclusions: string[];
  readonly staleBaseline: string[];
  readonly doubleBooked: string[];
  readonly invalidExclusions: string[];
  readonly pinMismatches: string[];
};

/**
 * Normalises a path so Windows and Linux compare and hash identically.
 *
 * @param path - Raw path / 生のパス
 * @returns Forward-slash path without surrounding space or leading './' / 正規化済みパス
 */
export function normalizePath(path: string): string {
  return path.trim().replace(/\\/g, '/').replace(/^\.\//, '');
}

/**
 * Tells whether `bun test` would discover the file.
 *
 * @param path - File path / ファイルパス
 * @returns true for a test file name / テストファイル名なら true
 */
export function isTestFilePath(path: string): boolean {
  return TEST_FILE_PATTERN.test(normalizePath(path));
}

/**
 * Parses the baseline text: one path per line, '#' comments, '-' marks a disabled line.
 *
 * @param text - Raw baseline file / 基準ファイルの内容
 * @returns All, active and disabled entries / 全・有効・無効のエントリ
 */
export function parseBaseline(text: string): Baseline {
  const all: string[] = [];
  const active: string[] = [];
  const disabled: string[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const retired = line.startsWith('-');
    const path = normalizePath(retired ? line.slice(1) : line);
    all.push(path);
    (retired ? disabled : active).push(path);
  }
  return { all, active, disabled };
}

/**
 * Hashes the full entry set. Disabling a line keeps the hash; adding or swapping one does not.
 *
 * @param baseline - Parsed baseline / パース済み基準
 * @returns Hex sha256 / 16進の sha256
 */
export function hashBaseline(baseline: Baseline): string {
  return hashEntries(baseline.all);
}

/**
 * Hashes the retired entries, so which lines are disabled is pinned, not just how many.
 *
 * @param baseline - Parsed baseline / パース済み基準
 * @returns Hex sha256 / 16進の sha256
 */
export function hashDisabled(baseline: Baseline): string {
  return hashEntries(baseline.disabled);
}

function hashEntries(entries: readonly string[]): string {
  return createHash('sha256').update(entries.join('\n')).digest('hex');
}

function parseExclusions(raw: unknown): { paths: string[]; invalid: string[] } {
  if (!Array.isArray(raw)) return { paths: [], invalid: ['the file must be a JSON array'] };
  const paths: string[] = [];
  const invalid: string[] = [];
  raw.forEach((item: unknown, index) => {
    const entry = (typeof item === 'object' && item !== null ? item : {}) as Record<
      string,
      unknown
    >;
    if (typeof entry.path !== 'string' || entry.path.trim() === '') {
      invalid.push(`entry ${index}: "path" is required`);
      return;
    }
    const path = normalizePath(entry.path);
    if (paths.includes(path)) invalid.push(`${path}: listed twice`);
    paths.push(path);
    if (!EXCLUSION_KINDS.includes(entry.kind)) {
      invalid.push(`${path}: "kind" must be deferred or known-failing`);
    }
    if (typeof entry.reason !== 'string' || entry.reason.trim() === '') {
      invalid.push(`${path}: "reason" is required`);
    }
    const hasTaskId = Number.isInteger(entry.taskId) && (entry.taskId as number) > 0;
    if (entry.kind === 'known-failing' && !hasTaskId) {
      invalid.push(`${path}: known-failing needs a "taskId" that tracks the fix`);
    }
  });
  return { paths, invalid };
}

/**
 * Compares the test files on disk with the gate manifests, exclusions and baseline.
 *
 * @param input - Test files, manifests, exclusions, baseline and pins / 検査の入力
 * @returns Violations by kind / 種類ごとの違反
 */
export function findUnlistedTests(input: UnlistedInput): UnlistedReport {
  const testFiles = new Set(input.testFiles.map(normalizePath));
  // Exact path match on purpose: bun's substring filter must not count as registration.
  const listed = new Set(input.manifests.flat().map(normalizePath));
  const { paths: excluded, invalid } = parseExclusions(input.exclusions);
  const excludedSet = new Set(excluded);
  const baselined = new Set(input.baseline.active);

  const unlisted = [...testFiles]
    .filter((f) => !listed.has(f) && !excludedSet.has(f) && !baselined.has(f))
    .sort();

  const staleBaseline: string[] = [];
  for (const path of input.baseline.active) {
    if (!testFiles.has(path)) staleBaseline.push(`${path} (no such test file)`);
    else if (listed.has(path)) staleBaseline.push(`${path} (now in a manifest)`);
    else if (excludedSet.has(path)) staleBaseline.push(`${path} (now excluded)`);
  }

  const pinMismatches: string[] = [];
  const sha = hashBaseline(input.baseline);
  if (sha !== input.pins.baselineSha256) {
    pinMismatches.push(
      `baseline sha256 is ${sha}, pinned ${input.pins.baselineSha256} — ` +
        'lines may only be disabled with a leading "-", never added, removed or replaced',
    );
  }
  const disabledSha = hashDisabled(input.baseline);
  if (disabledSha !== input.pins.baselineDisabledSha256) {
    pinMismatches.push(
      `disabled-line sha256 is ${disabledSha}, pinned ${input.pins.baselineDisabledSha256} — ` +
        'update BASELINE_DISABLED_SHA256 only when disabling more lines, never to re-enable one',
    );
  }
  if (input.baseline.active.length !== input.pins.baselineActiveCount) {
    pinMismatches.push(
      `baseline has ${input.baseline.active.length} active lines, ` +
        `pinned ${input.pins.baselineActiveCount}`,
    );
  }
  if (excluded.length > input.pins.maxExclusions) {
    pinMismatches.push(
      `${excluded.length} exclusions exceed the maximum ${input.pins.maxExclusions}`,
    );
  }

  return {
    unlisted,
    staleExclusions: excluded.filter((f) => !testFiles.has(f)),
    staleBaseline,
    doubleBooked: excluded.filter((f) => listed.has(f)),
    invalidExclusions: invalid,
    pinMismatches,
  };
}

/**
 * Tells whether the report should fail the check.
 *
 * @param report - Result of findUnlistedTests / 検査結果
 * @returns true when any violation exists / 違反があれば true
 */
export function hasViolations(report: UnlistedReport): boolean {
  return Object.values(report).some((entries) => entries.length > 0);
}
