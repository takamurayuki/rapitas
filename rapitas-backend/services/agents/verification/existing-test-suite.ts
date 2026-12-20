/**
 * existing-test-suite
 *
 * Evidence for a documentation-only change in a project that lacks a docs check
 * script (task 2036): decides which docs checks have no means to run and puts
 * the project's own docs check in their place, or every existing test file when
 * it declares none. Otherwise the named tests run as before. Not responsible for judging a claim (workflow/verify-claim.docs-only.ts).
 */
import { existsSync } from 'fs';
import { join } from 'path';
import { DRIFT_SCRIPT, STYLE_SCRIPT } from './check-catalog/docs-checks';
import { isDocsOnlyChange } from './docs-only-files';
import { inspectNamedTests, runNamedTests } from './named-tests';
import {
  findProjectDocsScript,
  runProjectDocsCheck,
  type ProjectDocsResult,
} from './project-docs-check';
import { isPlaywrightSpec, TEST_FILE_RE } from './related-tests';
import { isShellSafePath } from './shell-safe-path';
import { findUnrunnable } from './unrunnable-tests';
import { runCmd } from './verify-command-runner';
import { diffBaseRef, groupByProjectRoot } from './verifier-changed-files';
import { mergeChecks } from './verifier-project-lint';
import { testProject } from './verifier-project-typecheck-test';
import {
  docsAbsentReason,
  MAX_DETAIL_CHARS,
  type VerificationCheck,
  type VerificationCheckName,
} from './verification-check-types';

const DOCS_SCRIPTS: ReadonlyArray<[VerificationCheckName, string]> = [
  ['docs-style', STYLE_SCRIPT],
  ['docs-drift', DRIFT_SCRIPT],
];

/** Quoted path characters per testProject call; Windows limits a command line's length. */
const CHUNK_PATH_CHARS = 6000;
/** Two quotes and a space around each path in the command. */
const PATH_OVERHEAD = 3;

/** How one job gathers its test evidence and records the absent docs checks. */
export interface DocsEvidence {
  /** Timing label of the test run. */
  project: 'named' | 'suite';
  runTests: (texts: Array<string | null | undefined>) => Promise<VerificationCheck | null>;
  /** Gives the absent docs checks the project's own result, or flags them as having no means. */
  mark: (checks: VerificationCheck[]) => VerificationCheck[];
}

/**
 * True only when the script is in neither the worktree nor the diff base, so a
 * diff cannot remove a script to escape its check. An unreadable base is not absence.
 */
async function hasNoMeans(workdir: string, base: string, script: string): Promise<boolean> {
  if (existsSync(join(workdir, script))) return false;
  const listed = await runCmd(`git ls-tree --name-only ${base} -- "${script}"`, workdir);
  return listed.code === 0 && listed.stdout.trim() === '';
}

/**
 * Splits files so the quoted paths of one group stay within the limit. A
 * single longer path still gets its own group.
 *
 * @param files - Test files / テストファイル
 * @param limit - Path characters per group / 1回あたりの文字数
 * @returns Groups in the given order / 分割結果
 */
export function chunkByLength(files: string[], limit: number): string[][] {
  const chunks: string[][] = [];
  let used = 0;
  for (const file of files) {
    const size = file.length + PATH_OVERHEAD;
    if (chunks.length === 0 || used + size > limit) {
      chunks.push([]);
      used = 0;
    }
    chunks[chunks.length - 1]!.push(file);
    used += size;
  }
  return chunks;
}

/** A failed suite that ran nothing. */
function refusal(absent: string[], problems: string[]): VerificationCheck {
  return {
    name: 'test',
    ran: false,
    ok: false,
    errorCount: problems.length,
    details: [docsAbsentReason(absent), ...problems].join('\n').slice(0, MAX_DETAIL_CHARS),
  };
}

/** Every existing test file plus the named ones, or null when the list is unreadable. */
async function listSuite(workdir: string, named: string[]): Promise<string[] | null> {
  const listed = await runCmd('git ls-files -z --cached --others --exclude-standard', workdir);
  if (listed.code !== 0) return null;
  const found = listed.stdout
    .split('\0')
    .filter(
      (f) =>
        TEST_FILE_RE.test(f) &&
        !/(^|\/)node_modules\//.test(f) &&
        existsSync(join(workdir, f)) &&
        !isPlaywrightSpec(workdir, f),
    );
  return [...new Set([...found, ...named])];
}

/**
 * Runs the whole suite. Triage is off: with no code in the diff, base and head
 * are the same code and every red test would pass as "pre-existing".
 */
async function runSuite(
  workdir: string,
  texts: Array<string | null | undefined>,
  absent: string[],
  chunkLimit: number,
): Promise<VerificationCheck | null> {
  if (['0', 'false'].includes(process.env.RAPITAS_VERIFY_TESTS ?? '')) return null;
  const named = await inspectNamedTests(workdir, texts);
  if (named.problems.length > 0) return refusal(absent, named.problems);
  const files = await listSuite(workdir, named.files);
  if (!files) return refusal(absent, ['テストファイルの一覧を読めない']);
  if (files.length === 0) return refusal(absent, ['既存のテストが1件も無い']);
  const unsafe = files.filter((f) => !isShellSafePath(f));
  if (unsafe.length > 0) {
    return refusal(
      absent,
      unsafe.map((f) => `安全に渡せないパス: ${JSON.stringify(f)}`),
    );
  }
  const groups = groupByProjectRoot(workdir, files);
  // Checked before anything starts, so a partial run can never leave a passed count.
  const unrunnable = findUnrunnable(workdir, groups);
  if (unrunnable.length > 0) {
    return refusal(
      absent,
      unrunnable.map((f) => `実行できないテスト: ${f}`),
    );
  }
  const parts: VerificationCheck[] = [];
  const notRun: string[] = [];
  for (const [projectRoot, relFiles] of groups) {
    for (const chunk of chunkByLength(relFiles, chunkLimit)) {
      const part = await testProject(projectRoot, workdir, chunk, { skipTriage: true });
      if (part) {
        parts.push(part);
        notRun.push(...(part.notRunTests ?? []));
      } else {
        notRun.push(...chunk);
      }
    }
  }
  const merged = mergeChecks('test', parts);
  if (notRun.length === 0 && merged.ran && merged.ok && (merged.passedCount ?? 0) > 0) {
    return merged;
  }
  return {
    ...merged,
    ok: false,
    errorCount: Math.max(1, merged.errorCount + notRun.length),
    details: [
      docsAbsentReason(absent),
      ...notRun.map((f) => `実行できないテスト: ${f}`),
      merged.details,
    ]
      .join('\n')
      .slice(0, MAX_DETAIL_CHARS),
  };
}

/**
 * Chooses the test evidence for one job. Absence is judged only for a
 * documentation-only change.
 *
 * @param workdir - Worktree root / worktree ルート
 * @param allChanged - Every changed path / 全変更パス
 * @param preferredBaseBranch - Branch the worktree was cut from / 分岐元ブランチ
 * @param opts.chunkLimit - Overridden by tests only / テストのみ指定
 * @returns The test runner and the check marker / テスト実行と印付け
 */
export async function docsEvidence(
  workdir: string,
  allChanged: string[],
  preferredBaseBranch?: string | null,
  opts: { chunkLimit?: number } = {},
): Promise<DocsEvidence> {
  const absent: VerificationCheckName[] = [];
  if (isDocsOnlyChange(allChanged)) {
    const base = await diffBaseRef(workdir, preferredBaseBranch);
    for (const [name, script] of DOCS_SCRIPTS) {
      if (await hasNoMeans(workdir, base, script)) absent.push(name);
    }
  }
  // NOTE: Task 2122 — a project with its own docs check was asked to run 56 unrelated
  // tests instead, so every documentation task there stopped. Its check really runs here.
  const script = absent.length > 0 ? findProjectDocsScript(workdir) : null;
  const own: ProjectDocsResult | null = script ? await runProjectDocsCheck(workdir, script) : null;
  const mark = (checks: VerificationCheck[]) =>
    checks.map((c) =>
      absent.includes(c.name) && !c.ran ? { ...c, ...(own ?? { noMeans: true }) } : c,
    );
  if (absent.length === 0 || own) {
    return { project: 'named', runTests: (texts) => runNamedTests(workdir, texts), mark };
  }
  return {
    project: 'suite',
    runTests: (texts) => runSuite(workdir, texts, absent, opts.chunkLimit ?? CHUNK_PATH_CHARS),
    mark,
  };
}
