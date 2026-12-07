/**
 * verification-merge-guard
 *
 * Tells, before a self-verification measures anything, whether the worktree's
 * changes are swollen by an uncommitted merge of the base branch (task 1732),
 * and counts the files that would be measured. Read-only git; not responsible
 * for recording the refusal. Anything it cannot read means "measure".
 */
import { existsSync } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createLogger } from '../../config/logger';
import { runGitCommand } from '../github/git-exec';

const log = createLogger('services:workflow:verification-merge-guard');

// Both must hold, so a task that happens to make the same edit as develop is measured.
const MIN_MATCHED_FILES = 10;
// Keeps one command line below the Windows limit of 32k characters.
const HASH_BATCH = 50;
// The check runs before the POST response, which must arrive within 30s.
const GUARD_TIMEOUT_MS = 8_000;

/** What the guard saw. */
export interface MergeInspection {
  /** Files the gate would measure; null when it could not be counted. */
  changedFileCount: number | null;
  /** Why the measurement must not start, with the fix; null to measure. */
  refusal: string | null;
}

/** Collaborators; tests inject failures. */
export interface MergeGuardDeps {
  git?: (args: string[], cwd: string, timeoutMs: number) => Promise<string>;
  warn?: (context: object, message: string) => void;
  timeoutMs?: number;
}

type Git = (...args: string[]) => Promise<string>;

const paths = (output: string) => output.split('\0').filter(Boolean);

const REFUSED = '測定を始めていません（このまま測ると取り込んだ変更すべてが対象になります）。';

function mergeInProgress(conflicts: number): string {
  const head = `取り込みが未コミットです（MERGE_HEAD あり）。${REFUSED}`;
  return conflicts > 0
    ? `${head}衝突が ${conflicts} 件未解決です。直し方: 衝突を解決して git add し、git commit してから run-verification をやり直す。`
    : `${head}直し方: git commit で取り込みをコミットし、run-verification をやり直す。`;
}

// NOTE: A plain commit alone is not enough here — without a merge commit the fork
// point stays old and every incoming file is still counted as the task's change.
function mergedContentLeft(ref: string, matched: number, uncommitted: number): string {
  return (
    `取り込んだ内容が未コミットで残っています（未コミット ${uncommitted} 件のうち ${matched} 件が ${ref} と一致）。${REFUSED}` +
    `直し方: git add -A と git commit の後、git merge ${ref} で取り込みコミットを作ってから run-verification をやり直す。`
  );
}

async function resolveBase(git: Git, preferred: string | null | undefined) {
  const safe = preferred && !preferred.startsWith('-') ? preferred : null;
  const refs = [safe && `origin/${safe}`, 'origin/develop', safe, 'develop'];
  for (const ref of new Set(refs.filter((r): r is string => !!r))) {
    const mergeBase = (await git('merge-base', 'HEAD', ref).catch(() => '')).trim();
    if (mergeBase) return { ref, mergeBase };
  }
  return null;
}

async function untrackedAnd(git: Git, from: string): Promise<Set<string>> {
  const [tracked, untracked] = await Promise.all([
    git('diff', '--name-only', '--no-renames', '-z', from, '--'),
    git('ls-files', '--others', '--exclude-standard', '-z'),
  ]);
  return new Set([...paths(tracked), ...paths(untracked)]);
}

/** How many of the candidates hold exactly what `ref` holds (a deletion matches an absence). */
async function countMatching(
  git: Git,
  workdir: string,
  ref: string,
  candidates: string[],
): Promise<number> {
  const tree = new Map<string, string>();
  for (const entry of paths(await git('ls-tree', '-r', '-z', ref))) {
    const tab = entry.indexOf('\t');
    tree.set(entry.slice(tab + 1), entry.slice(0, tab).split(' ')[2]);
  }
  let matched = 0;
  const present: string[] = [];
  for (const path of candidates) {
    const info = await lstat(join(workdir, path)).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null;
      throw err;
    });
    if (!info) matched += tree.has(path) ? 0 : 1;
    else if (info.isFile() && tree.has(path)) present.push(path);
  }
  for (let i = 0; i < present.length; i += HASH_BATCH) {
    const batch = present.slice(i, i + HASH_BATCH);
    // Filters stay on: the tree holds converted line endings, the worktree may not.
    const ids = (await git('hash-object', '--', ...batch)).split('\n').filter(Boolean);
    if (ids.length !== batch.length) throw new Error('hash-object returned an unexpected count');
    matched += batch.filter((path, index) => tree.get(path) === ids[index].trim()).length;
  }
  return matched;
}

async function inspect(
  git: Git,
  workdir: string,
  preferred: string | null | undefined,
  found: MergeInspection,
  warn: NonNullable<MergeGuardDeps['warn']>,
): Promise<void> {
  let base: Awaited<ReturnType<typeof resolveBase>> = null;
  try {
    base = await resolveBase(git, preferred);
    if (base) found.changedFileCount = (await untrackedAnd(git, base.mergeBase)).size;
    else warn({ workdir }, '[merge-guard] no base ref, changed files not counted');
  } catch (err) {
    warn({ err, workdir }, '[merge-guard] changed files not counted');
  }

  const mergeHead = (await git('rev-parse', '--git-path', 'MERGE_HEAD')).trim();
  if (!mergeHead) throw new Error('rev-parse returned no MERGE_HEAD path');
  if (existsSync(resolve(workdir, mergeHead))) {
    // Set before reading the conflicts: the merge itself is already confirmed.
    found.refusal = mergeInProgress(0);
    const unmerged = await git('diff', '--name-only', '--diff-filter=U', '-z');
    found.refusal = mergeInProgress(new Set(paths(unmerged)).size);
    return;
  }
  if (!base) return;

  const uncommitted = await untrackedAnd(git, 'HEAD');
  const enough = (count: number) => count >= MIN_MATCHED_FILES && count * 2 >= uncommitted.size;
  if (!enough(uncommitted.size)) return;
  const incoming = new Set(
    paths(await git('diff', '--name-only', '--no-renames', '-z', base.mergeBase, base.ref, '--')),
  );
  const candidates = [...uncommitted].filter((path) => incoming.has(path));
  if (!enough(candidates.length)) return;
  const matched = await countMatching(git, workdir, base.ref, candidates);
  if (enough(matched)) found.refusal = mergedContentLeft(base.ref, matched, uncommitted.size);
}

/**
 * Inspect the worktree before a measurement. Never throws.
 *
 * @param workdir - Worktree root. / 作業ツリーのルート
 * @param preferredBaseBranch - Base branch of the task. / タスクの基準ブランチ
 * @param deps - Git, warn and time limit overrides. / 差し替え
 * @returns File count and the refusal, if any. / 変更ファイル数と拒否の理由
 */
export async function inspectUncommittedMerge(
  workdir: string,
  preferredBaseBranch: string | null | undefined,
  deps: MergeGuardDeps = {},
): Promise<MergeInspection> {
  const warn = deps.warn ?? ((context: object, message: string) => log.warn(context, message));
  const run =
    deps.git ??
    ((args: string[], cwd: string, timeoutMs: number) =>
      runGitCommand(args, cwd, { timeoutMs, skipLog: true }));
  const limit = deps.timeoutMs ?? GUARD_TIMEOUT_MS;
  const deadlineAt = Date.now() + limit;
  const git: Git = (...args) => {
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) return Promise.reject(new Error('merge guard timed out'));
    return run(['--no-optional-locks', ...args], workdir, remaining);
  };
  const found: MergeInspection = { changedFileCount: null, refusal: null };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('merge guard timed out')), limit);
    });
    await Promise.race([inspect(git, workdir, preferredBaseBranch, found, warn), deadline]);
  } catch (err) {
    warn({ err, workdir }, '[merge-guard] inspection failed, measuring anyway');
  } finally {
    clearTimeout(timer);
  }
  return { ...found };
}
