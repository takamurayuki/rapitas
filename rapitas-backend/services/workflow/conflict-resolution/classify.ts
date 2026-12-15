/**
 * Conflict classification
 *
 * Types the files that blocked a pre-PR base sync (develop-side move/split,
 * both-sides edit, list file, other), gathers the git facts for that from ref
 * diffs, and defines the record stored in transition metadata plus the
 * predicate a re-run entry reads. Not responsible for resolving conflicts
 * (task 1827) or for writing the transition row.
 */

/** Conflict type: moved_or_split (a), both_modified (b), list_file (c), other (d). */
export type ConflictType = 'moved_or_split' | 'both_modified' | 'list_file' | 'other';

const CONFLICT_TYPES: readonly ConflictType[] = [
  'moved_or_split',
  'both_modified',
  'list_file',
  'other',
];

/** What the base branch did to a file since the merge-base. */
export type UpstreamChange = 'deleted' | 'renamed' | 'modified' | 'unknown';

/** Git facts about one conflicted path. */
export interface ConflictFacts {
  path: string;
  upstream: UpstreamChange;
  taskSide: 'modified' | 'unknown';
}

/**
 * Persisted conflict record. `both_modified` only means both sides edited the
 * file — whether the edits duplicate each other is for the resolver (#1827).
 */
export interface ConflictRecord {
  version: 1;
  baseBranch: string;
  files: Array<{ path: string; type: ConflictType }>;
  types: ConflictType[];
  /** The re-run entry must run the conflict-resolution stage before anything else. */
  nextEntry: 'resolve_conflicts_first';
}

/** File names treated as ordered list files (whose merge is a union, task 1813). */
const LIST_FILE_PATTERN = /(^|\/)(ci-gate-tests|[^/]*-tests)\.txt$/;

function typeOf(facts: ConflictFacts): ConflictType {
  if (LIST_FILE_PATTERN.test(facts.path)) return 'list_file';
  if (facts.upstream === 'deleted' || facts.upstream === 'renamed') return 'moved_or_split';
  if (facts.upstream === 'modified' && facts.taskSide === 'modified') return 'both_modified';
  return 'other'; // undecidable → stop rather than guess
}

/**
 * Type each conflicted file and build the record.
 *
 * @param baseBranch - Branch merged into the task branch / 取り込み元
 * @param facts - Git facts per conflicted path / 衝突ファイルごとの事実
 * @returns The record, or null when there are no conflicted files / 記録（衝突なしは null）
 */
export function classifyConflicts(
  baseBranch: string,
  facts: ConflictFacts[],
): ConflictRecord | null {
  if (facts.length === 0) return null;
  // Every conflicted file is kept (no cap): a cut-off list would hide which file
  // blocked the merge. First occurrence of a repeated path wins.
  const seen = new Set<string>();
  const all = facts
    .filter((x) => !seen.has(x.path) && seen.add(x.path))
    .map((x) => ({ path: x.path, type: typeOf(x) }));
  const types = [...new Set(all.map((x) => x.type))]; // first-seen order, deduplicated
  return {
    version: 1,
    baseBranch,
    files: all,
    types,
    nextEntry: 'resolve_conflicts_first',
  };
}

/**
 * Build a record when no git facts could be read: every file is `other`.
 *
 * @param baseBranch - Branch merged into the task branch / 取り込み元
 * @param paths - Conflicted paths / 衝突ファイル
 * @returns The record, or null for an empty list / 記録
 */
export function buildConflictRecord(baseBranch: string, paths: string[]): ConflictRecord | null {
  return classifyConflicts(
    baseBranch,
    paths.map((path) => ({ path, upstream: 'unknown', taskSide: 'unknown' })),
  );
}

type RunGit = (args: string[], cwd: string) => Promise<string>;

/**
 * Read, from ref diffs only, what the base branch and the task did to each path.
 * Works after `merge --abort` (no index state is read). Any git failure yields
 * `unknown` facts rather than throwing.
 *
 * @param p - Worktree, base branch, paths and an injectable git runner / 入力
 * @returns One facts entry per path, in input order / パスごとの事実
 */
export async function collectConflictFacts(p: {
  gitCwd: string;
  baseBranch: string;
  paths: string[];
  runGit?: RunGit;
}): Promise<ConflictFacts[]> {
  const unknown = p.paths.map(
    (path): ConflictFacts => ({ path, upstream: 'unknown', taskSide: 'unknown' }),
  );
  try {
    const runGit: RunGit =
      p.runGit ?? (await import('../../github/git-exec')).runGitCommand.bind(null);
    const quiet = ['-c', 'core.quotepath=false'];
    const base = await runGit(['merge-base', 'HEAD', `origin/${p.baseBranch}`], p.gitCwd);
    const upstreamOut = await runGit(
      [...quiet, 'diff', '--name-status', '-M', base, `origin/${p.baseBranch}`],
      p.gitCwd,
    );
    const taskOut = await runGit([...quiet, 'diff', '--name-only', base, 'HEAD'], p.gitCwd);
    const upstream = new Map<string, UpstreamChange>();
    for (const line of upstreamOut.split('\n')) {
      const [status, from] = line.split('\t');
      if (!status || !from) continue;
      if (status.startsWith('D')) upstream.set(from, 'deleted');
      else if (status.startsWith('R')) upstream.set(from, 'renamed');
      else upstream.set(from, 'modified');
    }
    const taskFiles = new Set(taskOut.split('\n').filter(Boolean));
    return p.paths.map((path) => ({
      path,
      upstream: upstream.get(path) ?? 'unknown',
      taskSide: taskFiles.has(path) ? 'modified' : 'unknown',
    }));
  } catch {
    return unknown;
  }
}

/**
 * Validate an unknown value as a ConflictRecord. Accepts the record itself or
 * an object carrying it under `conflictRecord` (a base-sync result).
 *
 * @param value - Candidate value / 検証対象
 * @returns The record, or null when absent or malformed / 記録または null
 */
export function conflictRecordFrom(value: unknown): ConflictRecord | null {
  if (!value || typeof value !== 'object') return null;
  const o = value as Record<string, unknown>;
  if ('conflictRecord' in o) return conflictRecordFrom(o.conflictRecord);
  if (o.version !== 1 || typeof o.baseBranch !== 'string') return null;
  if (o.nextEntry !== 'resolve_conflicts_first') return null;
  const isType = (t: unknown): t is ConflictType => CONFLICT_TYPES.includes(t as ConflictType);
  if (!Array.isArray(o.files) || !Array.isArray(o.types)) return null;
  const filesOk = o.files.every((x) => !!x && typeof x.path === 'string' && isType(x.type));
  if (!filesOk || !o.types.every(isType)) return null;
  // Rebuilt field by field so a legacy `truncated` flag is not carried forward.
  return {
    version: 1,
    baseBranch: o.baseBranch,
    files: (o.files as ConflictRecord['files']).map((x) => ({ path: x.path, type: x.type })),
    types: o.types as ConflictType[],
    nextEntry: 'resolve_conflicts_first',
  };
}

/**
 * Metadata fragment for a transition row: the record under `conflictRecord`,
 * or an empty object so the key is absent when there is none.
 *
 * @param source - A record or a base-sync result carrying one / 記録または取り込み結果
 * @returns `{ conflictRecord }` or `{}` / メタデータ断片
 */
export function conflictRecordMetadata(source: unknown): { conflictRecord?: ConflictRecord } {
  const conflictRecord = conflictRecordFrom(source);
  return conflictRecord ? { conflictRecord } : {};
}

/**
 * Whether a re-run entry must run the conflict-resolution stage first.
 *
 * @param metadata - Metadata of the blocking transition row / 止めた遷移の metadata
 * @returns True for a valid record with nextEntry `resolve_conflicts_first` / 判定
 */
export function shouldResolveConflictsFirst(metadata: unknown): boolean {
  return conflictRecordFrom(metadata)?.nextEntry === 'resolve_conflicts_first';
}
