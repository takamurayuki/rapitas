/**
 * rework-line
 *
 * Line-level rework: a task counts when a later fix rewrote (deleted or
 * changed) a line the task wrote, judged by `git blame` on the fix's old side.
 * Candidates are listed from all commits, not from the wide count's candidates,
 * because the window here is the fix's own committer time. Does not change the
 * strict or wide counts.
 */
import { eligibleTasks, isFixSubject, withinWindowEnd, type Entry } from './rework-classify';
import type { FixBlame } from './rework-git-blame';
import {
  SECONDS_PER_DAY,
  type GitCommit,
  type LineEvidence,
  type ReworkCount,
  type ReworkLineTask,
} from './rework-types';

export interface ClassifyLinesInput {
  commits: GitCommit[];
  entries: Entry[];
  asOfEpoch: number;
  days: number;
  /** Blames one fix; called at most once per fix and only when some task window holds it. */
  blameOf: (fix: GitCommit) => FixBlame;
}

export interface ClassifyLinesResult {
  line: ReworkCount;
  blameFailures: number;
  lineTasks: ReworkLineTask[];
}

/**
 * Counts tasks whose lines were rewritten by a fix inside the window.
 *
 * @param input - Commits, entries, window and the blame lookup / 入力
 * @returns Count, blame failure count and per-task evidence / 行単位の集計
 */
export function classifyLines(input: ClassifyLinesInput): ClassifyLinesResult {
  const { commits, entries, asOfEpoch, days, blameOf } = input;
  const windowSec = days * SECONDS_PER_DAY;
  const { eligible } = eligibleTasks(entries, asOfEpoch, days);
  // A root commit has no parent to blame against, so it is never a candidate.
  const fixes = commits
    .filter((c) => c.parents.length === 1 && isFixSubject(c.subject))
    .sort((a, b) => a.time - b.time);

  const cache = new Map<string, FixBlame>();
  let blameFailures = 0;
  const blame = (fix: GitCommit): FixBlame => {
    let b = cache.get(fix.hash);
    if (!b) {
      b = blameOf(fix);
      cache.set(fix.hash, b);
      blameFailures += b.failures;
    }
    return b;
  };

  const lineTasks: ReworkLineTask[] = [];
  for (const { entry, pr, taskId } of eligible) {
    const merge = entry.chain;
    const own = new Set([merge.hash, ...entry.members.map((m) => m.hash)]);
    const evidence: LineEvidence[] = [];
    for (const fix of fixes) {
      if (fix.time <= merge.time || !withinWindowEnd(fix.time, merge.time, windowSec)) continue;
      if (own.has(fix.hash)) continue;
      const byPath = new Map<string, Array<[number, number]>>();
      for (const h of blame(fix).hunks) {
        if (![...h.hashes].some((x) => own.has(x))) continue;
        const list = byPath.get(h.path) ?? [];
        list.push([h.start, h.end]);
        byPath.set(h.path, list);
      }
      for (const [path, ranges] of byPath) evidence.push({ fixHash: fix.hash, path, ranges });
    }
    if (evidence.length > 0) {
      lineTasks.push({
        taskId,
        pr,
        mergeHash: merge.hash,
        mergeSubject: merge.subject.replace(/\r/g, ''),
        evidence,
      });
    }
  }
  return {
    line: {
      count: lineTasks.length,
      rate: eligible.length === 0 ? null : lineTasks.length / eligible.length,
    },
    blameFailures,
    lineTasks,
  };
}
