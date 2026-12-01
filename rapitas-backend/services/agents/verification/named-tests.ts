/**
 * named-tests
 *
 * For a task whose diff is EMPTY (a "confirm only" task), runs the test files that
 * the plan or acceptance criteria name and records the measured result, so the
 * success-claim check has real evidence. Not responsible for choosing tests of a
 * non-empty diff or for judging the claim (verify-claim.ts does that).
 */
import { existsSync, statSync } from 'fs';
import { join } from 'path';
import { runCmd } from './verify-command-runner';
import { isShellSafePath } from './shell-safe-path';
import { groupByProjectRoot } from './verifier-changed-files';
import { mergeChecks } from './verifier-project-lint';
import { testProject } from './verifier-project-typecheck-test';
import { MAX_DETAIL_CHARS, type VerificationCheck } from './verification-check-types';

/** A test file name, with or without backticks, optionally followed by `:line`. */
const NAMED_TEST_RE = /[\w@./\\-]+\.(?:test|spec)\.(?:tsx?|jsx?|cjs|mjs)/g;

/**
 * Pulls test file names out of free text (plan and acceptance criteria).
 *
 * @param texts - Plan body and criteria / 計画本文と完了条件
 * @returns Distinct names, slashes normalised / 重複のない名前
 */
export function extractNamedTests(texts: Array<string | null | undefined>): string[] {
  const names = new Set<string>();
  for (const text of texts) {
    for (const m of (text ?? '').matchAll(NAMED_TEST_RE)) {
      names.add(m[0].replace(/\\/g, '/').replace(/^\.\//, ''));
    }
  }
  return [...names];
}

/** True for a name that may be resolved inside the worktree (never absolute or `..`). */
function isInsideName(name: string): boolean {
  return (
    !name.startsWith('/') &&
    !/^[A-Za-z]:/.test(name) &&
    !name.split('/').includes('..') &&
    !name.startsWith('.') &&
    isShellSafePath(name)
  );
}

/**
 * Resolves names to existing worktree files. A name is resolved when it is an
 * existing relative path, or when exactly one tracked file ends with it.
 *
 * @param workdir - Worktree / 作業ツリー
 * @param names - Names from extractNamedTests / 抽出した名前
 * @returns Repo-relative files, and a reason per unresolved name / 解決したファイルと未解決の理由
 */
export async function resolveNamedTests(
  workdir: string,
  names: string[],
): Promise<{ files: string[]; unresolved: string[] }> {
  const files: string[] = [];
  const unresolved: string[] = [];
  for (const name of names) {
    if (!isInsideName(name)) {
      unresolved.push(`${JSON.stringify(name)}: worktree 内の安全な相対パスではない`);
      continue;
    }
    const exact = join(workdir, name);
    if (existsSync(exact) && statSync(exact).isFile()) {
      files.push(name);
      continue;
    }
    const listed = await runCmd(
      `git ls-files --cached --others --exclude-standard -- "*${name}"`,
      workdir,
    );
    const hits = (listed.code === 0 ? listed.stdout : '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l === name || l.endsWith(`/${name}`));
    if (hits.length === 1) files.push(hits[0]!);
    else
      unresolved.push(
        `${name}: ${hits.length === 0 ? '存在しない' : `複数一致 (${hits.join(', ')})`}`,
      );
  }
  return { files: [...new Set(files)], unresolved };
}

/**
 * Runs the tests the plan / criteria name and returns the merged `test` check.
 * Failure triage is OFF: with an empty diff the base and head are the same code,
 * so triage would class every red test as "pre-existing" and let it pass.
 *
 * @param workdir - Worktree with an empty diff / 差分0件の作業ツリー
 * @param texts - Plan body and acceptance criteria / 計画本文と完了条件
 * @returns The check, or null when nothing is named (or tests are disabled) / 検査。名指しなしなら null
 */
export async function runNamedTests(
  workdir: string,
  texts: Array<string | null | undefined>,
): Promise<VerificationCheck | null> {
  const names = extractNamedTests(texts);
  if (names.length === 0) return null;
  const { files, unresolved } = await resolveNamedTests(workdir, names);
  const parts: VerificationCheck[] = [];
  const notRunnable: string[] = [];
  for (const [projectRoot, relFiles] of groupByProjectRoot(workdir, files)) {
    const part = await testProject(projectRoot, workdir, relFiles, { skipTriage: true });
    if (part) {
      parts.push(part);
      notRunnable.push(...(part.notRunTests ?? []));
    } else {
      notRunnable.push(...relFiles);
    }
  }
  const disabled = ['0', 'false'].includes(process.env.RAPITAS_VERIFY_TESTS ?? '');
  if (parts.length === 0 && unresolved.length === 0 && disabled) return null;
  const merged = mergeChecks('test', parts);
  const problems = [
    ...unresolved.map((u) => `解決できない名指し: ${u}`),
    ...notRunnable.map((f) => `実行できない名指し: ${f}`),
  ];
  if (problems.length === 0) return merged;
  return {
    ...merged,
    ran: true,
    ok: false,
    errorCount: merged.errorCount + problems.length,
    details: [...problems, merged.details].join('\n').slice(0, MAX_DETAIL_CHARS),
  };
}
