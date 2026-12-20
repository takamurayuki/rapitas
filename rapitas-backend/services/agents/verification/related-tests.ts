/**
 * related-tests
 *
 * Discovers the test files RELATED to an agent's changed source files and
 * builds the scoped test command for the verification gate. The previous gate
 * only ran tests the agent itself touched — so "changed foo.ts, broke
 * foo.test.ts" (the main regression case) ran nothing. Relatedness is by
 * basename convention: `dir/name.test.*`, `dir/__tests__/name.*`, and
 * `tests/**`/`name.*` (this repo's two layouts). Not responsible for running
 * commands or merging check results.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'fs';
import { basename, extname, join, relative } from 'path';
import { buildRunnerCommand, buildScriptTestCommands } from './file-scoped-runner';
import {
  buildJoinedNodeTestCommand,
  buildNodeTestCommandPerFile,
  isNodeTestFile,
} from './node-test-runner';
import { isShellSafePath } from './shell-safe-path';
import { findMappedTests } from './related-tests-map';

export { detectFileScopedRunner, type FileScopedRunner } from './file-scoped-runner';

/** Conventional test-file naming (foo.test.ts / foo.spec.tsx / .mts / .cjs …). */
export const TEST_FILE_RE = /\.(test|spec)\.[cm]?[jt]sx?$/;

/** A file that imports Playwright's test runner is an E2E spec, not a unit test. */
const PLAYWRIGHT_IMPORT_RE =
  /from\s+['"]@playwright\/test['"]|require\(\s*['"]@playwright\/test['"]\s*\)/;

/**
 * Whether a test file is a Playwright spec. Unreadable files are not.
 *
 * NOTE: Temporaid task 1353 changed e2e/prediction.spec.ts and the gate ran it
 * with `vitest run`, which does not include it and exits 1 with "No test files
 * found", so the gate failed on every pass (2026-11-22). Running it under
 * Playwright instead would need browsers and a dev server inside the gate;
 * E2E is covered by the runtime browser check and CI.
 */
export function isPlaywrightSpec(projectRoot: string, file: string): boolean {
  try {
    return PLAYWRIGHT_IMPORT_RE.test(readFileSync(join(projectRoot, file), 'utf8'));
  } catch {
    return false;
  }
}

/** How deep to scan a tests/ tree for basename matches. */
const TESTS_DIR_MAX_DEPTH = 5;

/**
 * True when a candidate test filename targets the given source basename:
 * `name.test.ts`, `name.spec.tsx`, `name.unit.test.ts` — anything starting
 * with `name.` that matches the test-file convention.
 */
function targetsBasename(candidate: string, sourceBase: string): boolean {
  return candidate.startsWith(`${sourceBase}.`) && TEST_FILE_RE.test(candidate);
}

/** Safe directory listing — empty on missing/unreadable dirs. */
function listDir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/** Recursively collects test files in a tests/ tree matching any basename. */
function scanTestsTree(dir: string, bases: Set<string>, depth: number, out: string[]): void {
  if (depth > TESTS_DIR_MAX_DEPTH) return;
  for (const entry of listDir(dir)) {
    const p = join(dir, entry);
    let isDir = false;
    try {
      isDir = statSync(p).isDirectory();
    } catch {
      continue;
    }
    if (isDir) {
      // Integration suites bind live ports/DBs and are excluded from the default
      // run (bunfig pathIgnorePatterns); never pull them into the gate.
      if (entry === 'integration') continue;
      scanTestsTree(p, bases, depth + 1, out);
    } else {
      for (const base of bases) {
        if (targetsBasename(entry, base)) {
          out.push(p);
          break;
        }
      }
    }
  }
}

/**
 * Finds test files related to the changed SOURCE files by basename convention.
 *
 * @param projectRoot - Nearest package.json dir / プロジェクトルート
 * @param projectRelFiles - Changed code files relative to projectRoot / 変更ファイル
 * @returns Related test files relative to projectRoot (deduped) / 関連テスト
 */
export function findRelatedTestFiles(projectRoot: string, projectRelFiles: string[]): string[] {
  const sources = projectRelFiles.filter((f) => !TEST_FILE_RE.test(f));
  if (sources.length === 0) return [];

  const found = new Set<string>();
  // Mapped whole-flow tests, in the same absolute form so a convention hit dedupes with them.
  for (const t of findMappedTests(projectRoot, sources).found) found.add(join(projectRoot, t));
  const allBases = new Set<string>();

  for (const src of sources) {
    const base = basename(src, extname(src));
    allBases.add(base);
    const srcDirAbs = join(projectRoot, src, '..');

    // Same directory: name.test.ts / name.spec.tsx / name.unit.test.ts …
    for (const entry of listDir(srcDirAbs)) {
      if (targetsBasename(entry, base)) found.add(join(srcDirAbs, entry));
    }
    // Co-located __tests__/ directory.
    for (const entry of listDir(join(srcDirAbs, '__tests__'))) {
      if (targetsBasename(entry, base)) found.add(join(srcDirAbs, '__tests__', entry));
    }
  }

  // Project-level tests/ tree (this backend's layout: tests/services/foo.test.ts).
  const testsRoot = join(projectRoot, 'tests');
  if (existsSync(testsRoot)) {
    const treeHits: string[] = [];
    scanTestsTree(testsRoot, allBases, 0, treeHits);
    for (const hit of treeHits) found.add(hit);
  }

  return [...found].map((abs) => relative(projectRoot, abs).replace(/\\/g, '/')).sort();
}

/**
 * Builds the shell command to run `files`. `node:test` files run under
 * `node --test`; the rest under the runner detected for `projectRoot`. A mix is
 * chained with `&&`, so either failure is non-zero.
 *
 * @param projectRoot - Nearest package.json dir / プロジェクトルート
 * @param files - Test files relative to projectRoot / 実行対象のテストファイル
 * @param cores - Logical cores (defaults to this host; tests inject) / 論理コア数
 * @returns Shell command string / 実行コマンド
 */
export function buildFileScopedCommand(
  projectRoot: string,
  files: string[],
  cores?: number,
): string {
  const nodeFiles = files.filter((f) => isNodeTestFile(projectRoot, f));
  if (nodeFiles.length === 0) return buildRunnerCommand(projectRoot, files, cores);
  const others = files.filter((f) => !nodeFiles.includes(f));
  const node = buildJoinedNodeTestCommand(projectRoot, nodeFiles, cores);
  return others.length === 0
    ? node
    : `${node} && ${buildRunnerCommand(projectRoot, others, cores)}`;
}

/**
 * The test files in scope: the agent's own changed tests + tests related (by
 * basename) to its changed sources, split by runner. Paths the shell cannot
 * take safely are set apart. Null when tests are off.
 */
function selectScopedTests(
  projectRoot: string,
  workdir: string,
  relFiles: string[],
): { nodeFiles: string[]; others: string[]; unsafe: string[]; hasNodeTests: boolean } | null {
  const raw = process.env.RAPITAS_VERIFY_TESTS;
  if (raw === '0' || raw === 'false') return null;
  const projectRel = relFiles.map((f) =>
    relative(projectRoot, join(workdir, f)).replace(/\\/g, '/'),
  );
  const changedTests = projectRel.filter((f) => TEST_FILE_RE.test(f));
  const related = findRelatedTestFiles(projectRoot, projectRel);
  const scoped = [...new Set([...changedTests, ...related])].filter(
    (f) => !isPlaywrightSpec(projectRoot, f),
  );
  const unsafe = scoped.filter((f) => !isShellSafePath(f));
  const safe = scoped.filter(isShellSafePath);
  const nodeFiles = safe.filter((f) => isNodeTestFile(projectRoot, f));
  return {
    nodeFiles,
    others: safe.filter((f) => !nodeFiles.includes(f)),
    unsafe,
    // An unsafe node test counts too: it must not let the full suite back in.
    hasNodeTests: nodeFiles.length > 0 || unsafe.some((f) => isNodeTestFile(projectRoot, f)),
  };
}

/**
 * Builds the test command(s) for the gate, SCOPED to the agent's changed test
 * files PLUS the tests related to its changed sources. Running the whole suite
 * gates on pre-existing red tests and live-port collisions (false positives),
 * while the old changed-tests-only scoping missed source regressions entirely.
 *
 * File-scopeable runners (bun, vitest): scoped run, ON by default
 * (RAPITAS_VERIFY_TESTS=0 disables). Returns null when nothing is in scope —
 * a change with no related test is NOT gated on the rest of the suite.
 * - bun: ONE command for ALL test files using `--isolate`. Each file runs in its
 *   own module registry so mock.module state cannot leak across files, eliminating
 *   the false failures caused by process-global mock contamination.
 * - vitest: ONE command for all files (vitest isolates per-file already), via
 *   `<pm> exec vitest run <files>`. Frontend (vitest/pnpm, no bun.lock) used to
 *   fall through to the full-suite branch and gate on unrelated red tests.
 *
 * Other runners can't be file-scoped reliably, so they stay full-suite and
 * opt-in (RAPITAS_VERIFY_TESTS=1) — but never once a `node:test` file is in
 * scope; see findNotRunTests for what is then left out.
 *
 * `node:test` files get one command each (their TAP summary cannot be split by
 * file) and need neither a `test` script nor a package.json (task 1610).
 *
 * @param projectRoot - Nearest package.json dir (test runner cwd) / プロジェクトルート
 * @param workdir - The agent's worktree root / worktree ルート
 * @param relFiles - Changed code files relative to workdir / 変更コードファイル
 * @returns Shell commands (run each separately), or null when nothing should run / 実行コマンド群
 */
export function buildScopedTestCommands(
  projectRoot: string,
  workdir: string,
  relFiles: string[],
): string[] | null {
  const scope = selectScopedTests(projectRoot, workdir, relFiles);
  if (!scope) return null;
  const { nodeFiles, others, hasNodeTests } = scope;
  const commands = [
    ...buildNodeTestCommandPerFile(projectRoot, nodeFiles),
    ...buildScriptTestCommands(
      projectRoot,
      others,
      hasNodeTests ? undefined : process.env.RAPITAS_VERIFY_TESTS,
    ),
  ];
  return commands.length > 0 ? commands : null;
}

/**
 * Tests in scope whose path cannot be written into a command. They are never
 * run, and the check must fail for them.
 *
 * @param projectRoot - Nearest package.json dir / プロジェクトルート
 * @param workdir - The agent's worktree root / worktree ルート
 * @param relFiles - Changed code files relative to workdir / 変更コードファイル
 * @returns Test files relative to projectRoot / 安全に渡せないテスト
 */
export function findUnsafeTestPaths(
  projectRoot: string,
  workdir: string,
  relFiles: string[],
): string[] {
  return selectScopedTests(projectRoot, workdir, relFiles)?.unsafe ?? [];
}

/**
 * Tests that are in scope next to `node:test` files but have no command: their
 * runner cannot be scoped to files and the full suite is not allowed here.
 *
 * @param projectRoot - Nearest package.json dir / プロジェクトルート
 * @param workdir - The agent's worktree root / worktree ルート
 * @param relFiles - Changed code files relative to workdir / 変更コードファイル
 * @returns Test files relative to projectRoot that will not run / 走らせないテスト
 */
export function findNotRunTests(
  projectRoot: string,
  workdir: string,
  relFiles: string[],
): string[] {
  const scope = selectScopedTests(projectRoot, workdir, relFiles);
  if (!scope || !scope.hasNodeTests || scope.others.length === 0) return [];
  const commands = buildScriptTestCommands(projectRoot, scope.others, undefined);
  return commands.length === 0 ? scope.others : [];
}

/**
 * Tests the map names for the changed sources that do not exist. They are not run and
 * do not fail the check; the caller records them so a stale map row is noticed.
 *
 * @param projectRoot - Nearest package.json dir / プロジェクトルート
 * @param workdir - The agent's worktree root / worktree ルート
 * @param relFiles - Changed code files relative to workdir / 変更コードファイル
 * @returns Missing mapped test files relative to projectRoot / 存在しない対応テスト
 */
export function findMissingMappedTests(
  projectRoot: string,
  workdir: string,
  relFiles: string[],
): string[] {
  const raw = process.env.RAPITAS_VERIFY_TESTS;
  if (raw === '0' || raw === 'false') return [];
  const sources = relFiles
    .map((f) => relative(projectRoot, join(workdir, f)).replace(/\\/g, '/'))
    .filter((f) => !TEST_FILE_RE.test(f));
  return findMappedTests(projectRoot, sources).missing;
}
