/**
 * task-fit-split-parts
 *
 * Turns groups of purposes into the parts a split files (#1614): ordered so a
 * part comes after those it depends on, at most TASK_FIT_MAX_PARTS, with the
 * criteria every task carries. Pure — filing lives in task-fit-split.ts.
 */
import { TASK_FIT_MAX_PARTS as MAX_PARTS, type FitSplitPart, type TaskFit } from '../task-fit';
import type { BoundarySpec } from './inherit/boundary-table';
import { allFitFiles, normalizeFitPath, type FitPurpose } from './task-fit-measure';

// NOTE: Same sentence as SCOPED_EXAMPLE (services/assistant/criteria-rules.ts:127),
// copied so task-fit does not depend on services/assistant.
/** The test-scope criterion every split task carries. */
export const TEST_SCOPE_CRITERION =
  '変更したファイルのテストと、変更したファイルを直接 import しているテストファイルが通る（比較は、そのうち変更前からあるテストファイルを変更前のコードで1回だけ実行して行い、ディレクトリ全体やスイート全体は実行しない。変更前から落ちているテストは、件数と原因を verify.md に書く）';
// NOTE: States the test allowance explicitly. The bare "300 lines" wording made
// verifiers reject tests the policy allows (COMPONENT_SPLITTING_POLICY §2-1),
// forcing replans (1827, 1813, 1808 on 2026-12-07). Keep "300行" in it:
// withCommonCriteria dedupes on that substring.
// NOTE: A file already over the limit must not grow, and its split comes AFTER this task
// (user decision, 2026-12-16). The earlier "this task depends on the split" order stalled
// 1957 and 1961: the work was done first, then waited for a split that would conflict with it.
// NOTE: The split is no longer phrased as "file a split task and make it depend on this one".
// Verifiers read that as a requirement even when no large file grew, and held 2126 and 2202
// on 2026-12-22 as "unverified: no split task found". The split is out of this task's criteria.
/** The line-limit criterion every split task carries. */
export const LINE_LIMIT_CRITERION =
  '新しく作る製品のファイルは300行以内、テストファイルは500行以内に収める。既に300行を超えている製品のファイルは、このタスクで行数を増やさない（先に分割することは求めない）。そのファイルの分割はこのタスクの完了条件に含まない（分割のタスクの有無では判定しない。分割が要るなら、このタスクの後に別のタスクで行う）。例外: テストの登録簿（rapitas-backend/scripts/ の *-tests.txt）は新しいテストの登録が必須のため、このタスクで足したテストの行数ぶんだけ増えてよい';

/** One part a split files; part 0 stays in the task. */
export interface SplitPart {
  title: string;
  scope: string;
  files: string[];
  purposeIds: string[];
  acceptanceCriteria: string[];
  /** Indexes of earlier parts this one waits for; 0 is the original task. */
  dependsOn: number[];
  /** 1-based rows of the parent's boundary table this part inherits; absent copies all. */
  boundaryRows?: BoundarySpec;
}

/** A dependency dropped because it closed a cycle. */
export interface DroppedDependency {
  from: string;
  to: string;
}

const squash = (s: string) => s.replace(/\s+/g, '');
const unique = <T>(xs: T[]) => [...new Set(xs)];

/**
 * The criteria with the test-scope and 300-line criteria added unless a
 * criterion already says the same.
 *
 * @param criteria - A part's criteria / 部の完了条件
 * @returns Criteria with the common ones / 共通条件を足した完了条件
 */
export function withCommonCriteria(criteria: string[]): string[] {
  const out = [...criteria];
  if (!out.some((c) => c.includes('直接 import しているテスト'))) out.push(TEST_SCOPE_CRITERION);
  if (!out.some((c) => c.includes('300行'))) out.push(LINE_LIMIT_CRITERION);
  return out;
}

/**
 * Criteria of the task no purpose took, kept in part 1 so none is dropped.
 *
 * @param parts - Parts of a purpose split / 部
 * @param current - The task's criteria now / 現在の完了条件
 * @returns Parts with part 1 extended, and what was added / 1部目を広げた部と追加した条件
 */
export function assignLeftoverCriteria(
  parts: SplitPart[],
  current: string[],
): { parts: SplitPart[]; unassigned: string[] } {
  const taken = new Set(parts.flatMap((p) => p.acceptanceCriteria).map(squash));
  const unassigned = current.filter((c) => !taken.has(squash(c)));
  if (unassigned.length === 0 || parts.length === 0) return { parts, unassigned };
  const [first, ...rest] = parts;
  return {
    parts: [
      { ...first, acceptanceCriteria: [...first.acceptanceCriteria, ...unassigned] },
      ...rest,
    ],
    unassigned,
  };
}

// NOTE: Specs are kept per purpose (`number[][]`), not united: whether a spec names a
// real row is only known against the parent's table, where a missed spec means "all".
const mergeRows = (specs: Array<BoundarySpec | undefined>): { boundaryRows?: number[][] } => {
  const sets = specs.flatMap((s): number[][] =>
    !s || s.length === 0 ? [[]] : s.every(Array.isArray) ? (s as number[][]) : [s as number[]],
  );
  return sets.every((s) => s.length === 0) ? {} : { boundaryRows: sets };
};

function mergeGroup(group: FitPurpose[]): Omit<SplitPart, 'dependsOn'> {
  return {
    ...mergeRows(group.map((p) => p.boundaryRows)),
    title: group[0].title,
    scope: group.map((p) => p.scope).join(' / '),
    files: unique(group.flatMap((p) => p.files)),
    purposeIds: group.map((p) => p.id),
    acceptanceCriteria: unique(group.flatMap((p) => p.acceptanceCriteria)),
  };
}

/** Stable topological order of the groups; an edge closing a cycle is dropped. */
function orderGroups(groups: FitPurpose[][]): {
  order: number[];
  deps: Map<number, Set<number>>;
  dropped: DroppedDependency[];
} {
  const groupOf = new Map<string, number>();
  groups.forEach((g, i) => g.forEach((p) => groupOf.set(p.id, i)));
  const deps = new Map<number, Set<number>>();
  const edges = new Map<number, DroppedDependency[]>();
  groups.forEach((g, i) => {
    deps.set(i, new Set());
    edges.set(i, []);
    for (const p of g) {
      for (const d of p.dependsOn) {
        const j = groupOf.get(d);
        if (j === undefined || j === i) continue;
        deps.get(i)!.add(j);
        edges.get(i)!.push({ from: p.id, to: d });
      }
    }
  });
  const order: number[] = [];
  const placed = new Set<number>();
  const dropped: DroppedDependency[] = [];
  // Whether `to` can reach `target` through dependencies not yet placed.
  const reaches = (to: number, target: number): boolean => {
    const seen = new Set<number>();
    const stack = [to];
    while (stack.length > 0) {
      const at = stack.pop()!;
      if (at === target) return true;
      if (seen.has(at) || placed.has(at)) continue;
      seen.add(at);
      stack.push(...deps.get(at)!);
    }
    return false;
  };
  while (order.length < groups.length) {
    const left = groups.map((_, i) => i).filter((i) => !placed.has(i));
    const next = left.find((i) => [...deps.get(i)!].every((j) => placed.has(j)));
    if (next !== undefined) {
      order.push(next);
      placed.add(next);
      continue;
    }
    // NOTE: A cycle (R1). Only the edges of the earliest group on a cycle that
    // lead back to it are dropped; a dependency into the cycle from outside
    // (a -> b with b <-> c) is a real ordering and is kept.
    const onCycle = left.find((i) => [...deps.get(i)!].some((j) => reaches(j, i)))!;
    const closing = new Set([...deps.get(onCycle)!].filter((j) => reaches(j, onCycle)));
    dropped.push(...edges.get(onCycle)!.filter((e) => closing.has(groupOf.get(e.to)!)));
    for (const j of closing) deps.get(onCycle)!.delete(j);
  }
  return { order, deps, dropped };
}

/**
 * The parts of a purpose split. Files no purpose names stay in part 1.
 *
 * @param fit - The researcher's report / 調査の申告
 * @param groups - Groups of purposes sharing product files / 群
 * @returns Parts in filing order and the dependencies dropped / 部と捨てた依存
 */
export function buildSplitParts(
  fit: Pick<TaskFit, 'plannedFiles' | 'purposes'>,
  groups: FitPurpose[][],
): { parts: SplitPart[]; droppedDependencies: DroppedDependency[] } {
  const { order, deps, dropped } = orderGroups(groups);
  const partOf = new Map<number, number>();
  order.forEach((g, i) => partOf.set(g, Math.min(i, MAX_PARTS - 1)));
  const parts: SplitPart[] = [];
  order.forEach((g) => {
    const index = partOf.get(g)!;
    const merged = mergeGroup(groups[g]);
    const waits = [...deps.get(g)!].map((j) => partOf.get(j)!).filter((j) => j !== index);
    const existing = parts[index];
    if (!existing) {
      parts[index] = { ...merged, dependsOn: unique(waits).sort((a, b) => a - b) };
      return;
    }
    // Surplus groups are folded into the last part so no requirement is lost.
    parts[index] = {
      title: existing.title,
      scope: `${existing.scope} / ${merged.scope}`,
      files: unique([...existing.files, ...merged.files]),
      purposeIds: [...existing.purposeIds, ...merged.purposeIds],
      acceptanceCriteria: unique([...existing.acceptanceCriteria, ...merged.acceptanceCriteria]),
      dependsOn: unique([...existing.dependsOn, ...waits]).sort((a, b) => a - b),
      ...mergeRows([existing.boundaryRows, merged.boundaryRows]),
    };
  });
  const named = new Set(parts.flatMap((p) => p.files));
  const loose = allFitFiles({ plannedFiles: fit.plannedFiles, purposes: [] }).filter(
    (f) => !named.has(normalizeFitPath(f)),
  );
  if (parts[0] && loose.length > 0)
    parts[0] = { ...parts[0], files: [...parts[0].files, ...loose] };
  return { parts, droppedDependencies: dropped };
}

/**
 * Parts as stored in a question's metadata: an older split (no dependencies)
 * makes every part wait for the original task, as before #1614.
 *
 * @param stored - `split` of the stored task-fit / 保存された分割案
 * @returns Parts to file / 起票する部
 */
export function toSplitParts(stored: Array<FitSplitPart | SplitPart>): SplitPart[] {
  return stored.map((p, i) => {
    const s = p as Partial<SplitPart> & FitSplitPart;
    return {
      title: s.title,
      scope: s.scope,
      files: Array.isArray(s.files) ? s.files : [],
      purposeIds: Array.isArray(s.purposeIds) ? s.purposeIds : [],
      acceptanceCriteria: Array.isArray(s.acceptanceCriteria) ? s.acceptanceCriteria : [],
      dependsOn: Array.isArray(s.dependsOn) ? s.dependsOn : i > 0 ? [0] : [],
      ...(Array.isArray(s.boundaryRows) ? { boundaryRows: s.boundaryRows } : {}),
    };
  });
}
