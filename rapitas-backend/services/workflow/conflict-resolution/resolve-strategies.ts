/**
 * Conflict resolution strategies
 *
 * Resolves the two typical develop-merge conflicts without a person: (a) the
 * base moved/split a file the task edited — the task's hunks are moved into the
 * new file(s); (b) both sides fixed the same test — the base side is taken.
 * The result is committed only if the injected verifier passes; otherwise the
 * worktree is reset to the SHA held before resolving.
 * Not responsible for list files (task 1813) or the aux-AI path.
 */
import { existsSync, readFileSync, writeFileSync } from 'fs';
import { join, posix, resolve as resolvePath } from 'path';
import { createLogger } from '../../../config/logger';
import { applyEdits, parseHunks, planRelocation, type Edit } from './resolve-strategies-relocate';

const log = createLogger('workflow:resolve-strategies');

/** Which strategy resolved (or was attempted on) the merge. */
export type StrategyType = 'moved_or_split' | 'both_modified';

/**
 * Outcome; never thrown. `rolled_back` is reported only after the worktree is
 * confirmed back at the held SHA; `rollback_failed` means it could not be confirmed.
 */
export type StrategyResult =
  | { status: 'resolved'; strategy: StrategyType; files: string[] }
  | {
      status: 'rolled_back' | 'rollback_failed';
      strategy: StrategyType;
      files: string[];
      reason: string;
    }
  | { status: 'not_applicable'; reason: string };

/** Injected git runner (trimmed stdout, throws on non-zero). */
export type StrategyGit = (
  args: string[],
  cwd: string,
  opts?: { skipLog?: boolean },
) => Promise<string>;

const QUIET = ['-c', 'core.quotepath=false'];
const TEST_PATH = /\.(test|spec)\./;
// NOTE: Mirrors classify.ts LIST_FILE_PATTERN; list files belong to task 1813.
const LIST_FILE = /(^|\/)(ci-gate-tests|[^/]*-tests)\.txt$/;

const lines = (s: string): string[] =>
  s
    .split('\n')
    .map((x) => x.trim())
    .filter(Boolean);
const na = (reason: string): StrategyResult => ({ status: 'not_applicable', reason });

type Plan =
  | { kind: 'relocate'; path: string; candidates: string[] }
  | { kind: 'theirs'; path: string };

/**
 * Reset to `origSha` and confirm it: HEAD matches, no MERGE_HEAD, clean status.
 * A failed reset is retried once after `merge --abort`. Never throws; anything
 * that cannot be read counts as not restored.
 */
async function restoreHead(
  git: (args: string[]) => Promise<string>,
  cwd: string,
  origSha: string,
): Promise<boolean> {
  const attempt = (args: string[]) =>
    git(args).then(
      () => true,
      (err) => {
        log.error({ err, args }, '[resolve-strategies] rollback command failed');
        return false;
      },
    );
  if (!(await attempt(['reset', '--hard', origSha]))) {
    await attempt(['merge', '--abort']);
    await attempt(['reset', '--hard', origSha]);
  }
  try {
    const head = await git(['rev-parse', 'HEAD']);
    const mergeHead = resolvePath(cwd, await git(['rev-parse', '--git-path', 'MERGE_HEAD']));
    const dirty = await git(['status', '--porcelain']);
    return head === origSha && !existsSync(mergeHead) && dirty === '';
  } catch (err) {
    log.error({ err, origSha }, '[resolve-strategies] rollback could not be confirmed');
    return false;
  }
}

/**
 * Try to resolve the in-progress merge by strategy, verify, and commit — or
 * reset to the pre-resolution HEAD when anything fails after the first write.
 *
 * @param p - Worktree, git runner, verifier and an optional file reader / 入力
 * @returns resolved | rolled_back | rollback_failed | not_applicable / 結果
 */
export async function resolveByStrategy(p: {
  cwd: string;
  runGit: StrategyGit;
  verify: (files: string[]) => Promise<boolean>;
  readText?: (path: string) => string;
}): Promise<StrategyResult> {
  const { cwd } = p;
  const readText = p.readText ?? ((path: string) => readFileSync(path, 'utf8'));
  const git = (args: string[]) => p.runGit(args, cwd, { skipLog: true });
  let origSha: string;
  let mergeBase: string;
  let conflicts: string[];
  let upstream: Map<string, { status: string; to?: string }>;
  let added: string[];
  let taskFiles: Set<string>;
  try {
    // HEAD during a conflicted merge is still the task side, so it is the SHA to return to.
    origSha = await git(['rev-parse', 'HEAD']);
    await git(['rev-parse', '-q', '--verify', 'MERGE_HEAD']);
    mergeBase = await git(['merge-base', 'HEAD', 'MERGE_HEAD']);
    conflicts = lines(await git([...QUIET, 'diff', '--name-only', '--diff-filter=U']));
    if (conflicts.length === 0) return na('no conflicts');
    // Unstaged edits other than the conflicts would be lost by reset --hard.
    const unstaged = lines(await git([...QUIET, 'diff', '--name-only']));
    if (unstaged.some((f) => !conflicts.includes(f))) return na('worktree has unstaged changes');
    upstream = new Map();
    added = [];
    for (const l of lines(
      await git([...QUIET, 'diff', '--name-status', '-M', mergeBase, 'MERGE_HEAD']),
    )) {
      const [status, a, b] = l.split('\t');
      if (!status || !a) continue;
      if (status.startsWith('A')) added.push(a);
      upstream.set(a, { status: status[0], to: b });
    }
    taskFiles = new Set(lines(await git([...QUIET, 'diff', '--name-only', mergeBase, origSha])));
  } catch (err) {
    return na(`git facts unreadable: ${err instanceof Error ? err.message : String(err)}`);
  }

  // 1. Plan every conflicted file; any file without a strategy leaves everything untouched.
  const plans: Plan[] = [];
  for (const path of conflicts) {
    const up = upstream.get(path);
    if (LIST_FILE.test(path)) return na(`list file ${path} is left to the union merge`);
    if (!up || !taskFiles.has(path)) return na(`no strategy for ${path}`);
    if (up.status === 'R' && up.to) {
      plans.push({ kind: 'relocate', path, candidates: [up.to] });
    } else if (up.status === 'D') {
      const dir = posix.dirname(path);
      const candidates = added.filter((a) => dir === '.' || a.startsWith(`${dir}/`));
      if (candidates.length === 0) return na(`${path} was deleted without a new home`);
      plans.push({ kind: 'relocate', path, candidates });
    } else if (up.status === 'M' && TEST_PATH.test(path)) {
      plans.push({ kind: 'theirs', path });
    } else {
      return na(`no strategy for ${path}`);
    }
  }
  const relocates = plans.filter(
    (x): x is Extract<Plan, { kind: 'relocate' }> => x.kind === 'relocate',
  );
  const strategy: StrategyType = relocates.length > 0 ? 'moved_or_split' : 'both_modified';

  // 2. Compute the relocated contents in memory before touching the tree.
  const contents = new Map<string, string>();
  const originals = new Map<string, string>();
  const edits = new Map<string, Edit[]>();
  try {
    for (const r of relocates) {
      for (const c of r.candidates) {
        if (!originals.has(c)) originals.set(c, readText(join(cwd, c)));
      }
      const diff = await git([
        ...QUIET,
        'diff',
        '--no-color',
        '-U3',
        mergeBase,
        origSha,
        '--',
        r.path,
      ]);
      const cands = new Map(r.candidates.map((c) => [c, originals.get(c) as string]));
      const plan = planRelocation(parseHunks(diff), cands);
      if (!plan.ok) return na(`${r.path}: ${plan.reason}`);
      for (const [c, list] of plan.edits) edits.set(c, [...(edits.get(c) ?? []), ...list]);
    }
    for (const [c, list] of edits) {
      const sorted = [...list].sort((a, b) => a.start - b.start);
      for (let i = 1; i < sorted.length; i++) {
        if (sorted[i].start < sorted[i - 1].start + sorted[i - 1].len)
          return na(`${c}: edits overlap`);
      }
      contents.set(c, applyEdits(originals.get(c) as string, list));
    }
  } catch (err) {
    return na(`planning failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  // 3. Apply. From the first write on, every failure resets to origSha.
  const touched = [
    ...contents.keys(),
    ...plans.filter((x) => x.kind === 'theirs').map((x) => x.path),
  ];
  const rollback = async (reason: string): Promise<StrategyResult> => {
    const restored = await restoreHead(git, cwd, origSha);
    const status = restored ? 'rolled_back' : 'rollback_failed';
    return { status, strategy, files: conflicts, reason };
  };
  try {
    for (const [c, text] of contents) {
      writeFileSync(join(cwd, c), text);
      await git(['add', '--', c]);
    }
    for (const x of plans) {
      if (x.kind === 'theirs') {
        await git(['checkout', '--theirs', '--', x.path]);
        await git(['add', '--', x.path]);
      } else {
        await git(['rm', '-q', '-f', '--', x.path]);
      }
    }
    if ((await git(['diff', '--name-only', '--diff-filter=U'])).length > 0) {
      return rollback('unmerged paths remain after applying');
    }
  } catch (err) {
    return rollback(`applying failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  // 4. Verify the touched files and the task's own files; commit only on success.
  const toVerify = [...new Set([...touched, ...taskFiles])].filter((f) => existsSync(join(cwd, f)));
  const ok = await p.verify(toVerify).catch(() => false);
  if (!ok) return rollback('verification failed');
  try {
    await git(['commit', '--no-edit']);
  } catch (err) {
    return rollback(`commit failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  return { status: 'resolved', strategy, files: conflicts };
}
