/**
 * named-tests
 *
 * For a task whose diff is EMPTY (a "confirm only" task), runs the test files that
 * the plan or acceptance criteria name and records the measured result, so the
 * success-claim check has real evidence. Not responsible for choosing tests of a
 * non-empty diff or for judging the claim (verify-claim.ts does that).
 */
import { existsSync, realpathSync, statSync } from 'fs';
import { join, relative, sep } from 'path';
import { runCmd } from './verify-command-runner';
import { isShellSafePath } from './shell-safe-path';
import { stripMachineReadableFences } from './named-tests-fence';
import { findUnrunnable } from './unrunnable-tests';
import { groupByProjectRoot } from './verifier-changed-files';
import { mergeChecks } from './verifier-project-lint';
import { testProject } from './verifier-project-typecheck-test';
import { MAX_DETAIL_CHARS, type VerificationCheck } from './verification-check-types';

/** Something that looks like a test file name somewhere inside a token. */
const TEST_NAME_HINT_RE = /\.(?:test|spec)\.(?:tsx?|jsx?|cjs|mjs)/;
/** A WHOLE token that is a safe test file name — never a partial match (task 1699 F1). */
const SAFE_TEST_NAME_RE = /^[A-Za-z0-9_./\\-]+\.(?:test|spec)\.(?:tsx?|jsx?|cjs|mjs)$/;
/** A backtick span is one quoted unit: inside it, only whitespace separates names. */
const BACKTICK_SPAN_RE = /`([^`\n]*)`/g;
/** A maximal run of the only characters a name may contain. */
const SAFE_RUN_RE = /[A-Za-z0-9_./\-]+/g;
/**
 * The ONLY characters allowed right before a name in prose (besides the start of
 * the word): brackets, quotes and punctuation. An allow-list on purpose — any other
 * character (half-width kana, a full-width slash, `$`, a letter of any script) may
 * be part of one longer name, so the word is rejected instead (task 1699 F1).
 */
const LEFT_SEPARATOR_RE = /[([<{'",;:=、。〈《「『【〔（，：；［｛]/;
/** Allowed right after a name: closing punctuation, or Japanese text such as `が通る`. */
const RIGHT_ALLOWED_RE = /[)\]>}'",;:!、。〉》」』】〕），：；］｝！぀-ゟ゠-ヿ㐀-鿿]/;
/** Wrapping quotes / brackets and trailing punctuation that are not part of a name. */
const WRAPPER_RE = /^['"(<[]+|['")>\],.;:!]+$/g;

/** Adds one candidate token to names or rejected (taken whole or not at all). Returns the name. */
function classifyToken(raw: string, names: Set<string>, rejected: Set<string>): string | null {
  if (!TEST_NAME_HINT_RE.test(raw) || /[*?]/.test(raw)) return null;
  const token = raw.replace(WRAPPER_RE, '').replace(/(?::\d+){1,2}$/, '');
  if (!SAFE_TEST_NAME_RE.test(token)) {
    rejected.add(raw);
    return null;
  }
  const name = token.replace(/\\/g, '/').replace(/^\.\//, '');
  names.add(name);
  return name;
}

/** A prose name accepted after a separator; resolved later against real files (rule 3). */
export interface SeparatedName {
  name: string;
  /** The separator character right before the name in the text. */
  left: string;
}

/**
 * Splits free text into test file names and tokens that mention a test file but
 * are not a safe name. A token is taken whole or not at all: `bad$ok.test.cjs`,
 * `badあok.test.cjs` and `bad,ok.test.cjs` are rejected, never shortened to
 * `ok.test.cjs` (task 1699 F1). In prose a name must (1) follow an allow-listed
 * separator, (2) have no path text before it in the same word, and (3) not be
 * the tail of an existing longer name — rule 3 needs the file list, so the
 * separated names are returned for runNamedTests to check. Globs (`*`, `?`) are
 * patterns, not names, and are ignored.
 *
 * @param texts - Plan body and criteria / 計画本文と完了条件
 * @returns Names, rejected tokens and names that followed a separator / 名前・不採用・区切り後の名前
 */
export function scanNamedTests(texts: Array<string | null | undefined>): {
  names: string[];
  rejected: string[];
  separated: SeparatedName[];
} {
  const names = new Set<string>();
  const rejected = new Set<string>();
  const separated: SeparatedName[] = [];
  for (const text of texts) {
    // NOTE: declared files are a forecast, not a request to run them (task 1833).
    const body = stripMachineReadableFences(text ?? '');
    // NOTE: a quoted span is never split on Japanese — that is how a name got shortened.
    for (const span of body.matchAll(BACKTICK_SPAN_RE)) {
      for (const raw of span[1]!.split(/\s+/)) classifyToken(raw, names, rejected);
    }
    for (const word of body.replace(BACKTICK_SPAN_RE, ' ').split(/\s+/)) {
      if (!TEST_NAME_HINT_RE.test(word) || /[*?]/.test(word)) continue;
      for (const run of word.matchAll(SAFE_RUN_RE)) {
        if (!TEST_NAME_HINT_RE.test(run[0])) continue;
        const leftText = word.slice(0, run.index);
        const before = leftText === '' ? undefined : leftText[leftText.length - 1];
        const after = word[run.index + run[0].length];
        // NOTE: any separator is also a legal file-name character, so path text before
        // it in the same word may make one longer name (`t/bad,ok.test.cjs`).
        const leftOk =
          before === undefined ||
          (LEFT_SEPARATOR_RE.test(before) && !/[A-Za-z0-9_./\-]/.test(leftText));
        const rightOk = after === undefined || RIGHT_ALLOWED_RE.test(after);
        if (!leftOk || !rightOk) {
          rejected.add(word);
          continue;
        }
        const name = classifyToken(run[0], names, rejected);
        if (name && before !== undefined) separated.push({ name, left: before });
      }
    }
  }
  return { names: [...names], rejected: [...rejected], separated };
}

/**
 * Pulls test file names out of free text (plan and acceptance criteria).
 *
 * @param texts - Plan body and criteria / 計画本文と完了条件
 * @returns Distinct names, slashes normalised / 重複のない名前
 */
export function extractNamedTests(texts: Array<string | null | undefined>): string[] {
  return scanNamedTests(texts).names;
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
 * True when the file's real path (junctions and symlinks followed) stays inside
 * the worktree's real path (task 1699 F3). A string check cannot see a link.
 */
function isReallyInside(workdir: string, file: string): boolean {
  try {
    const rel = relative(realpathSync(workdir), realpathSync(join(workdir, file)));
    return rel !== '' && !rel.startsWith('..') && !rel.startsWith(sep) && !/^[A-Za-z]:/.test(rel);
  } catch {
    return false;
  }
}

/** The single tracked / untracked-not-ignored file that ends with `name`, or why not. */
async function findBySuffix(workdir: string, name: string): Promise<string | { why: string }> {
  const listed = await runCmd(
    `git ls-files --cached --others --exclude-standard -- "*${name}"`,
    workdir,
  );
  const hits = (listed.code === 0 ? listed.stdout : '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l === name || l.endsWith(`/${name}`));
  if (hits.length === 1) return hits[0]!;
  return { why: hits.length === 0 ? '存在しない' : `複数一致 (${hits.join(', ')})` };
}

/**
 * Names that follow a separator but are the tail of an existing longer file name
 * (`テスト、ok.test.cjs`): the text may name that file, so it is ambiguous
 * (task 1699 F1, rule 3). Fails closed when the file list cannot be read.
 */
async function findShadowed(workdir: string, separated: SeparatedName[]): Promise<string[]> {
  if (separated.length === 0) return [];
  const listed = await runCmd('git ls-files -z --cached --others --exclude-standard', workdir);
  if (listed.code !== 0) {
    return separated.map((s) => `${s.name}: ファイル一覧を読めず曖昧さを確かめられない`);
  }
  const files = listed.stdout.split('\0').map((f) => f.replace(/\\/g, '/'));
  return separated
    .filter((s) => files.some((f) => f.endsWith(`${s.left}${s.name}`)))
    .map((s) => `${JSON.stringify(s.left + s.name)}: 別の名前の末尾と区別できない`);
}

/**
 * Resolves names to existing worktree files. A name is resolved when it is an
 * existing relative path, or when exactly one tracked file ends with it — and in
 * both cases the file's real path is inside the worktree.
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
    const hit =
      existsSync(exact) && statSync(exact).isFile() ? name : await findBySuffix(workdir, name);
    if (typeof hit !== 'string') unresolved.push(`${name}: ${hit.why}`);
    else if (!isReallyInside(workdir, hit)) unresolved.push(`${name}: 実体が worktree の外にある`);
    else files.push(hit);
  }
  return { files: [...new Set(files)], unresolved };
}

/** `files` are workdir-relative, `groups` the same by project root, `problems` one line each. */
export interface NamedTestInspection {
  named: boolean;
  files: string[];
  groups: Map<string, string[]>;
  problems: string[];
}

/**
 * Resolves the named tests and collects every reason they cannot all run.
 *
 * @param workdir - Worktree / 作業ツリー
 * @param texts - Plan body and acceptance criteria / 計画本文と完了条件
 * @returns Resolved files and problems; runs no test / 解決結果と問題。テストは実行しない
 */
export async function inspectNamedTests(
  workdir: string,
  texts: Array<string | null | undefined>,
): Promise<NamedTestInspection> {
  const { names, rejected, separated } = scanNamedTests(texts);
  if (names.length === 0 && rejected.length === 0) {
    return { named: false, files: [], groups: new Map(), problems: [] };
  }
  const { files, unresolved } = await resolveNamedTests(workdir, names);
  const groups = groupByProjectRoot(workdir, files);
  const problems = [
    ...rejected.map((r) => `解決できない名指し: ${JSON.stringify(r)}: 安全なファイル名ではない`),
    ...(await findShadowed(workdir, separated)).map((a) => `解決できない名指し: ${a}`),
    ...unresolved.map((u) => `解決できない名指し: ${u}`),
    ...findUnrunnable(workdir, groups).map((f) => `実行できない名指し: ${f}`),
  ];
  return { named: true, files, groups, problems };
}

/**
 * Runs the tests the plan / criteria name and returns the merged `test` check.
 * Every name must resolve and be runnable BEFORE anything starts (task 1699 F4):
 * otherwise no process is launched and the check fails with no counts, so a
 * partial run can never leave a passedCount for a success claim to lean on.
 * Failure triage is OFF: with an empty diff the base and head are the same code,
 * so triage would class every red test as "pre-existing" and let it pass.
 *
 * NOTE: a refusal is `ran: false, ok: false` (nothing ran); mergeChecks keeps
 * such a part as a failure instead of dropping it as "not applicable".
 *
 * @param workdir - Worktree with an empty diff / 差分0件の作業ツリー
 * @param texts - Plan body and acceptance criteria / 計画本文と完了条件
 * @returns The check, or null when nothing is named (or tests are disabled) / 検査。名指しなしなら null
 */
export async function runNamedTests(
  workdir: string,
  texts: Array<string | null | undefined>,
): Promise<VerificationCheck | null> {
  if (['0', 'false'].includes(process.env.RAPITAS_VERIFY_TESTS ?? '')) return null;
  const { named, groups, problems } = await inspectNamedTests(workdir, texts);
  if (!named) return null;
  if (problems.length > 0) {
    return {
      name: 'test',
      ran: false,
      ok: false,
      errorCount: problems.length,
      details: ['名指しのテストを1件も実行していない:', ...problems]
        .join('\n')
        .slice(0, MAX_DETAIL_CHARS),
    };
  }
  const parts: VerificationCheck[] = [];
  const notRun: string[] = [];
  for (const [projectRoot, relFiles] of groups) {
    const part = await testProject(projectRoot, workdir, relFiles, { skipTriage: true });
    if (part) {
      parts.push(part);
      notRun.push(...(part.notRunTests ?? []));
    } else {
      notRun.push(...relFiles);
    }
  }
  const merged = mergeChecks('test', parts);
  if (notRun.length === 0 && merged.ran) return merged;
  // Defence in depth: the pre-check above should make this unreachable.
  return {
    ...merged,
    ran: true,
    ok: false,
    errorCount: merged.errorCount + Math.max(1, notRun.length),
    details: [...notRun.map((f) => `実行できない名指し: ${f}`), merged.details]
      .join('\n')
      .slice(0, MAX_DETAIL_CHARS),
  };
}
