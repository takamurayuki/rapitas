/**
 * verifier-project-typecheck-test
 *
 * tsc (scoped, with a full-run fallback) and scoped test runs for one project
 * root of the agent's changed files. Split out of automated-verifier.ts
 * (file-size limit, task 1602); does not decide the overall verdict.
 */
import { existsSync, mkdirSync, writeFileSync, unlinkSync } from 'fs';
import { extname, join, relative } from 'path';
import { isNodeTestCommand, isNodeTestFile } from './node-test-runner';
import {
  buildScopedTestCommands,
  findNotRunTests,
  findRelatedTestFiles,
  findUnsafeTestPaths,
  TEST_FILE_RE,
} from './related-tests';
import { isShellSafePath } from './shell-safe-path';
import { annotateTestCheck } from './test-check-notes';
import { triageTestFailures } from './test-triage';
import { buildTriagedTestCheck } from './test-triage-report';
import { runCmd } from './verify-command-runner';
import { runMeasuredTests } from './verification-test-measurement';
import { resolveBin, unverifiableCheck } from './verifier-project-lint';
import { CODE_EXTENSIONS } from './verifier-changed-files';
import { MAX_DETAIL_CHARS, type VerificationCheck } from './verification-check-types';

/** Test suites routinely run much longer than lint/tsc. */
const TEST_TIMEOUT_MS = 300_000;

/**
 * Extracts tsc error file paths (relative to the project root) from
 * `tsc --noEmit --pretty false` output. Pure — the verifier's testable core.
 */
export function parseTscErrorFiles(output: string): string[] {
  const files: string[] = [];
  for (const line of output.split('\n')) {
    // e.g. "src/foo.ts(12,5): error TS2322: ..."
    const m = line.match(/^(.+?)\((\d+),(\d+)\):\s+error\s+TS\d+/);
    if (m) files.push(m[1].trim().replace(/\\/g, '/'));
  }
  return files;
}

/** Default-ON kill switch for the scoped (changed-files-only) typecheck. */
function scopedTscEnabled(): boolean {
  const v = (process.env.RAPITAS_VERIFY_SCOPED_TSC ?? '').trim().toLowerCase();
  return v !== '0' && v !== 'false' && v !== 'off';
}

/**
 * TS error codes that mean the type ENVIRONMENT is missing (module / type-defs /
 * node-or-bun global resolution failures), not that the agent's code is wrong.
 * When the scoped (narrow-include) typecheck surfaces ANY of these, the narrowed
 * program dropped an ambient/global provider — the scope is unreliable, so we
 * re-run a FULL typecheck. Falling back is always correctness-safe: a genuine
 * "cannot find module" bug is re-reported by the full run too, so the worst case
 * is slower, never a wrong verdict.
 */
const ENV_FAILURE_TS_CODES = new Set(['TS2307', 'TS2688', 'TS2591', 'TS2580', 'TS18003']);

/** True when scoped tsc output carries an env-resolution failure (→ use full). */
function looksLikeBrokenTypeEnv(output: string): boolean {
  for (const m of output.matchAll(/error (TS\d+)/g)) {
    if (ENV_FAILURE_TS_CODES.has(m[1]!)) return true;
  }
  return false;
}

/** A compiler/configuration failure is not an attributable source diagnostic. */
function incompleteTypecheck(code: number, output: string): boolean {
  const files = parseTscErrorFiles(output);
  return (
    code !== 0 &&
    (code !== 2 || files.length === 0 || files.some((file) => !CODE_EXTENSIONS.has(extname(file))))
  );
}

/**
 * Run tsc over ONLY the changed files (+ their transitive imports) instead of the
 * whole project, via a temp tsconfig that extends the project's real config (so
 * strictness/paths/lib are identical). `types: ['bun']` re-supplies the global
 * type environment that the full `include` provides implicitly — without it a
 * narrow include loses node/bun globals. Measured ~6× faster (13.8s → 2.3s on
 * this backend) with an IDENTICAL changed-file error set (verified positive AND
 * negative). Returns the raw tsc output, or null when scoping isn't applicable.
 *
 * @param bin - Resolved tsc binary. / 解決済みtscバイナリ
 * @param projectRoot - Project whose tsconfig.json to extend. / 対象プロジェクト
 * @param relFiles - Changed files, relative to projectRoot. / 変更ファイル(相対)
 * @returns Combined stdout+stderr, or null to fall back to full. / 出力 or null
 */
async function runScopedTypecheck(
  bin: string,
  projectRoot: string,
  relFiles: string[],
): Promise<string | null> {
  // `types: ['bun']` only fits a bun project; for others the global env differs,
  // so skip scoping and let the caller run full (conservative until validated).
  if (!existsSync(join(projectRoot, 'node_modules', 'bun-types'))) return null;

  const cfgPath = join(projectRoot, `.rapitas-verify-scoped-${process.pid}.tsconfig.json`);
  const cfg = {
    extends: './tsconfig.json',
    // incremental:false avoids littering a .tsbuildinfo per run (no speedup for
    // --noEmit anyway, measured).
    compilerOptions: { types: ['bun'], incremental: false },
    include: relFiles.map((f) => f.replace(/\\/g, '/')),
  };
  try {
    writeFileSync(cfgPath, JSON.stringify(cfg));
    const res = await runCmd(`"${bin}" -p "${cfgPath}" --noEmit --pretty false`, projectRoot, {
      heavy: true,
    });
    const out = `${res.stdout}\n${res.stderr}`;
    // Invalid scope or abnormal compiler exit requires a full re-run.
    return looksLikeBrokenTypeEnv(out) || incompleteTypecheck(res.code, out) ? null : out;
  } catch {
    return null; // any failure → fall back to full
  } finally {
    try {
      unlinkSync(cfgPath);
    } catch {
      /* best-effort */
    }
  }
}

/**
 * `--incremental` args for the FULL tsc run, with the build info kept inside the
 * worktree (`.rapitas-verify-cache/`, git-ignored) — never in node_modules, which
 * is a junction every worktree shares. Scoped runs stay non-incremental: their
 * include list changes every time. Returns '' when the cache dir can't be made.
 *
 * @param projectRoot - Project being typechecked. / 対象プロジェクト
 * @returns Extra tsc arguments (leading space) or ''. / 追加の tsc 引数
 */
function fullTscIncrementalArgs(projectRoot: string): string {
  const dir = join(projectRoot, '.rapitas-verify-cache');
  try {
    mkdirSync(dir, { recursive: true });
  } catch {
    return '';
  }
  return ` --incremental --tsBuildInfoFile "${join(dir, 'tsc-full.tsbuildinfo')}"`;
}

/** Typechecks a project; gates on tsc errors located in the changed files. */
export async function typecheckProject(
  projectRoot: string,
  workdir: string,
  relFiles: string[],
): Promise<VerificationCheck | null> {
  if (!existsSync(join(projectRoot, 'tsconfig.json'))) return null;
  const bin = resolveBin(projectRoot, workdir, 'tsc');
  if (!bin) {
    // tsconfig.json present but tsc unresolved → broken setup, fail closed.
    return unverifiableCheck(
      'typecheck',
      'tsconfig.json is present but the tsc binary could not be resolved (worktree node_modules missing?).',
    );
  }
  // Fast path: typecheck only the changed files. Falls through to a FULL run when
  // scoping doesn't apply or looks unreliable — same verdict, just slower.
  const scopedOut = scopedTscEnabled()
    ? await runScopedTypecheck(
        bin,
        projectRoot,
        relFiles.map((file) => relative(projectRoot, join(workdir, file)).replace(/\\/g, '/')),
      )
    : null;
  let combined: string;
  if (scopedOut !== null) {
    combined = scopedOut;
  } else {
    const res = await runCmd(
      `"${bin}" --noEmit --pretty false${fullTscIncrementalArgs(projectRoot)}`,
      projectRoot,
      {
        heavy: true,
      },
    );
    combined = `${res.stdout}\n${res.stderr}`;
    if (incompleteTypecheck(res.code, combined)) {
      return unverifiableCheck(
        'typecheck',
        `tsc exited ${res.code}:\n${combined.slice(0, MAX_DETAIL_CHARS)}`,
      );
    }
  }
  const errorFiles = parseTscErrorFiles(combined);
  // Only count errors located in the files the agent changed (avoids gating on
  // pre-existing type errors elsewhere in the project).
  const changedRel = new Set(
    relFiles.map((f) => relative(projectRoot, join(workdir, f)).replace(/\\/g, '/')),
  );
  const offending = errorFiles.filter((f) => changedRel.has(f));
  const errorCount = offending.length;
  return {
    name: 'typecheck',
    ran: true,
    ok: errorCount === 0,
    errorCount,
    details:
      errorCount === 0
        ? 'tsc --noEmit: no new errors in changed files'
        : `tsc errors in changed files:\n${offending.slice(0, 40).join('\n')}`.slice(
            0,
            MAX_DETAIL_CHARS,
          ),
  };
}

/**
 * Runs the project's tests, SCOPED to the agent's changed test files PLUS the
 * tests related to its changed sources (see related-tests.ts) — so the gate
 * catches "changed foo.ts, broke foo.test.ts" without gating on pre-existing
 * red tests or live-env collisions. Returns null when tests are disabled
 * (RAPITAS_VERIFY_TESTS=0) or nothing is in scope. Without a `test` script only
 * `node:test` files run; a node run whose count cannot be read never passes, and
 * tests in scope that cannot run beside them are recorded in `notRunTests`.
 */
export async function testProject(
  projectRoot: string,
  workdir: string,
  relFiles: string[],
  opts: { skipTriage?: boolean } = {},
): Promise<VerificationCheck | null> {
  const commands = buildScopedTestCommands(projectRoot, workdir, relFiles) ?? [];
  const unsafePaths = findUnsafeTestPaths(projectRoot, workdir, relFiles);
  if (commands.length === 0 && unsafePaths.length === 0) return null;
  // One `--isolate` run per command gives every file its own module registry (no mock leaks).
  const failures: string[] = [];
  // NOTE: heavy: true (from develop) keeps the scoped test runs in the heavy-command lane.
  const measured = await runMeasuredTests(
    commands,
    projectRoot,
    TEST_TIMEOUT_MS,
    (c, cwd, timeoutMs) => runCmd(c, cwd, { timeoutMs, heavy: true }),
  );
  for (const { command, res } of measured.runs) {
    if (res.code === 0) continue;
    const detail =
      res.code === 124
        ? `timed out after ${TEST_TIMEOUT_MS / 1000}s`
        : (res.stdout || res.stderr).slice(-MAX_DETAIL_CHARS);
    failures.push(`${command} failed:\n${detail}`);
  }
  const ok = failures.length === 0;
  const notRunTests = findNotRunTests(projectRoot, workdir, relFiles);
  const failed = new Set(measured.runs.filter((r) => r.res.code !== 0).map((r) => r.command));
  const annotate = (check: VerificationCheck, isCounted = (c: string) => failed.has(c)) =>
    annotateTestCheck(
      { ...check, failedCount: measured.failedCount, exitCode: measured.exitCode },
      measured.runs,
      notRunTests,
      isCounted,
      unsafePaths,
    );
  // Triage pre-existing vs. new failures so the gate doesn't block on tests already red
  // before this change (RAPITAS_TEST_TRIAGE=0|false disables; opts.skipTriage skips it).
  const triageFlag = (process.env.RAPITAS_TEST_TRIAGE ?? '').trim().toLowerCase();
  if (!ok && !opts.skipTriage && triageFlag !== '0' && triageFlag !== 'false') {
    const projectRel = relFiles.map((f) =>
      relative(projectRoot, join(workdir, f)).replace(/\\/g, '/'),
    );
    const changedTests = projectRel.filter((f) => TEST_FILE_RE.test(f));
    const related = findRelatedTestFiles(projectRoot, projectRel);
    const candidates = [...new Set([...changedTests, ...related])].filter(isShellSafePath);
    // Triage only what ran: non-node files are not run when every command is node.
    const scopedFiles = commands.every(isNodeTestCommand)
      ? candidates.filter((f) => isNodeTestFile(projectRoot, f))
      : candidates;
    if (scopedFiles.length > 0) {
      // NOTE: null triage = indeterminate; never fall through to the raw fail-closed return (task 659).
      const triage = await triageTestFailures(projectRoot, workdir, scopedFiles);
      const triaged = buildTriagedTestCheck({
        triage,
        scopedFiles,
        rawFailures: failures,
        commandCount: commands.length,
        maxDetailChars: MAX_DETAIL_CHARS,
      });
      // After triage only new failures are counted (node: one command per file).
      const isNew = (c: string) => !!triage?.newFailures.some((f) => c.endsWith(` "${f}"`));
      // keep the count (task 1542 D6)
      return annotate({ ...triaged, passedCount: measured.passedCount }, isNew);
    }
  }
  return annotate({
    name: 'test',
    ran: true,
    ok,
    errorCount: failures.length,
    passedCount: measured.passedCount,
    details: ok
      ? `${commands.length} test command(s): passed`
      : failures.join('\n\n').slice(0, MAX_DETAIL_CHARS),
  });
}
