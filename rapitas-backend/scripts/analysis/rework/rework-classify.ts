/**
 * rework-classify
 *
 * Pure rules that turn a commit list into the rework report: which merges are
 * counted, which are observing, and which revert or fix marks a task as rework.
 * Runs no git itself; file lists come in through a callback.
 */
import {
  SECONDS_PER_DAY,
  type GitCommit,
  type ReworkReport,
  type ReworkTask,
} from './rework-types';

const PR_PREFIX = 'Merge pull request #';
// NOTE: The only free-form text read is this fixed merge heading shape (constraint 4).
const TASK_MERGE_RE =
  /^Merge pull request #(\d+) from ([^/\s]+)\/(?:feature|bugfix|chore)\/t(\d+)-/;
const FIX_SUBJECT_RE = /^fix(\([^)]*\))?!?:/;
const REVERTS_LINE_RE = /^This reverts commit ([0-9a-f]{40})\b/gm;

/**
 * True when a commit heading has the fix type (`fix:`, `fix(scope):`, `fix!:`).
 *
 * @param subject - Commit subject / コミットの見出し
 */
export function isFixSubject(subject: string): boolean {
  return FIX_SUBJECT_RE.test(subject.replace(/\r/g, ''));
}

/**
 * Upper edge of the rework window, shared by the wide and line-level counts.
 *
 * @param time - Epoch seconds of the later commit / 後続の時刻
 * @param mergeTime - Epoch seconds of the task merge / マージの時刻
 * @param windowSec - Window length in seconds / 窓の秒数
 * @returns True when `time` is no later than the end of the window (inclusive)
 */
export function withinWindowEnd(time: number, mergeTime: number, windowSec: number): boolean {
  return time <= mergeTime + windowSec;
}

export type MergeKind =
  | { kind: 'task'; pr: number; taskId: number }
  | { kind: 'excluded' }
  | { kind: 'ignored' };

/**
 * Classifies a merge commit by its heading.
 *
 * @param subject - Merge commit subject / マージの見出し
 * @returns task (counted), excluded (PR merge without readable task id) or ignored (not a PR merge)
 */
export function parseMergeSubject(subject: string): MergeKind {
  const s = subject.replace(/\r/g, '');
  const m = TASK_MERGE_RE.exec(s);
  if (m) return { kind: 'task', pr: Number(m[1]), taskId: Number(m[3]) };
  if (s.startsWith(PR_PREFIX)) return { kind: 'excluded' };
  return { kind: 'ignored' };
}

/**
 * True when a changed path is product code (not test, lockfile, generated messages or docs).
 *
 * @param path - Repo-relative path with forward slashes / リポジトリ相対パス
 */
export function isProductFile(path: string): boolean {
  const p = path.replace(/\\/g, '/');
  const base = p.slice(p.lastIndexOf('/') + 1);
  if (/(^|\/)__tests__\//.test(p)) return false;
  if (/\.(test|spec)\./.test(base)) return false;
  if (/^(pnpm-lock\.yaml|bun\.lockb?|package-lock\.json|Cargo\.lock|yarn\.lock)$/.test(base)) {
    return false;
  }
  if (/(^|\/)messages\/[^/]+\.json$/.test(p)) return false;
  if (p.startsWith('docs/')) return false;
  return true;
}

/** Where a commit entered the first-parent line. */
export interface Entry {
  /** Index on the first-parent chain, oldest first. */
  position: number;
  /** Committer time of the chain commit that brought it in. */
  time: number;
  /** The chain commit itself. */
  chain: GitCommit;
  /** Commits it brought in: branch side for a merge, itself for a direct commit. */
  members: GitCommit[];
}

/**
 * Assigns every commit to the first-parent commit that brought it into the ref.
 *
 * @param commits - All commits reachable from the ref / 全コミット
 * @param head - Hash of the ref tip / 先端
 * @returns Entries oldest first
 */
export function assignEntries(commits: GitCommit[], head: string): Entry[] {
  const byHash = new Map(commits.map((c) => [c.hash, c]));
  const chain: GitCommit[] = [];
  for (let c = byHash.get(head); c; c = c.parents[0] ? byHash.get(c.parents[0]) : undefined) {
    chain.push(c);
  }
  chain.reverse();

  const visited = new Set<string>();
  return chain.map((c, position) => {
    visited.add(c.hash);
    const members: GitCommit[] = [];
    if (c.parents.length <= 1) {
      members.push(c);
    } else {
      // Branch side only: ancestors already seen belong to an earlier entry.
      const stack = c.parents.slice(1);
      while (stack.length) {
        const h = stack.pop()!;
        const m = byHash.get(h);
        if (!m || visited.has(h)) continue;
        visited.add(h);
        members.push(m);
        stack.push(...m.parents);
      }
    }
    return { position, time: c.time, chain: c, members };
  });
}

export interface ClassifyInput {
  entries: Entry[];
  /** Epoch seconds of the as-of date (00:00 UTC). */
  asOfEpoch: number;
  days: number;
  /** Changed paths of a commit against its first parent. */
  filesOf: (commit: GitCommit) => string[];
}

export type ClassifyResult = Pick<
  ReworkReport,
  'denominator' | 'strict' | 'wide' | 'observing' | 'excluded' | 'tasks'
>;

/** A mature task merge that is part of the denominator. */
export interface EligibleTask {
  entry: Entry;
  pr: number;
  taskId: number;
}

/**
 * Picks the merges every counting method shares as its denominator.
 *
 * @param entries - Entries oldest first / エントリ
 * @param asOfEpoch - As-of time in epoch seconds / 基準時刻
 * @param days - Window length in days / 窓の日数
 * @returns Mature task merges plus the observing and excluded counts / 分母の対象と件数
 */
export function eligibleTasks(
  entries: Entry[],
  asOfEpoch: number,
  days: number,
): { eligible: EligibleTask[]; observing: number; excluded: number } {
  const windowSec = days * SECONDS_PER_DAY;
  const eligible: EligibleTask[] = [];
  let observing = 0;
  let excluded = 0;
  for (const entry of entries) {
    const merge = entry.chain;
    if (merge.parents.length < 2 || merge.time >= asOfEpoch) continue;
    const parsed = parseMergeSubject(merge.subject);
    if (parsed.kind === 'ignored') continue;
    if (parsed.kind === 'excluded') {
      excluded += 1;
      continue;
    }
    if (asOfEpoch - merge.time < windowSec) {
      observing += 1;
      continue;
    }
    eligible.push({ entry, pr: parsed.pr, taskId: parsed.taskId });
  }
  return { eligible, observing, excluded };
}

function rate(count: number, total: number): number | null {
  return total === 0 ? null : count / total;
}

/**
 * Counts rework per merged task.
 *
 * @param input - Entries, as-of time, window and file lookup / 入力
 * @returns Counts, rates and the tasks judged as rework / 集計結果
 */
export function classify(input: ClassifyInput): ClassifyResult {
  const { entries, asOfEpoch, days, filesOf } = input;
  const windowSec = days * SECONDS_PER_DAY;
  const tasks: ReworkTask[] = [];
  const { eligible, observing, excluded } = eligibleTasks(entries, asOfEpoch, days);
  const denominator = eligible.length;

  for (const { entry, pr, taskId } of eligible) {
    const merge = entry.chain;

    const own = new Set([merge.hash, ...entry.members.map((m) => m.hash)]);
    const inWindow = entries.filter(
      (e) => e.position > entry.position && withinWindowEnd(e.time, merge.time, windowSec),
    );
    const revertHashes: string[] = [];
    const fixCandidates: GitCommit[] = [];
    for (const later of inWindow) {
      for (const c of later.members) {
        if (c.parents.length > 1) continue;
        const subject = c.subject.replace(/\r/g, '');
        if (subject.startsWith('Revert')) {
          const targets = [...c.body.matchAll(REVERTS_LINE_RE)].map((x) => x[1]);
          if (targets.some((t) => own.has(t))) revertHashes.push(c.hash);
        } else if (isFixSubject(subject)) {
          fixCandidates.push(c);
        }
      }
    }

    const fixHashes: string[] = [];
    if (fixCandidates.length) {
      const taskFiles = new Set(filesOf(merge).filter(isProductFile));
      for (const fix of fixCandidates) {
        if (filesOf(fix).some((f) => isProductFile(f) && taskFiles.has(f))) {
          fixHashes.push(fix.hash);
        }
      }
    }

    const strict = revertHashes.length > 0;
    const wide = strict || fixHashes.length > 0;
    if (wide) {
      tasks.push({
        taskId,
        pr,
        mergeHash: merge.hash,
        mergeSubject: merge.subject.replace(/\r/g, ''),
        strict,
        wide,
        revertHashes,
        fixHashes,
      });
    }
  }

  const strictCount = tasks.filter((t) => t.strict).length;
  return {
    denominator,
    strict: { count: strictCount, rate: rate(strictCount, denominator) },
    wide: { count: tasks.length, rate: rate(tasks.length, denominator) },
    observing,
    excluded,
    tasks,
  };
}
