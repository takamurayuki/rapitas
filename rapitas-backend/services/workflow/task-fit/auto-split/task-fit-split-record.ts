/** Builds the transition metadata that records what a split did. */

import { droppedBoundaryRows, type ParentExclusion } from './inherit';
import type { SplitPart } from './task-fit-split-parts';
import type { TaskFitSplitOptions } from './task-fit-split';

const pick = (p: SplitPart) => ({
  purposeIds: p.purposeIds,
  title: p.title,
  scope: p.scope,
  files: p.files,
});

/**
 * The record of one split.
 *
 * @param opts - Options of the split / 分割の指定
 * @param parts - Parts, the kept one first / 分割案(先頭が残す分)
 * @param before - Criteria before narrowing / 絞る前の完了条件
 * @param followUps - Filed follow-up ids / 起票した後続ID
 * @param unassigned - Criteria no part claimed / どの分にも入らない条件
 * @param excludedDecisions - Decisions removed from the parent / 親から外した決定
 * @param parentDescription - Parent description, for dropped boundary rows / 親の本文
 * @returns Metadata object / 記録内容
 */
export function splitRecord(
  opts: TaskFitSplitOptions,
  parts: SplitPart[],
  before: string[],
  followUps: number[],
  unassigned: string[],
  excludedDecisions: ParentExclusion['excluded'],
  parentDescription?: string | null,
) {
  return {
    stage: opts.stage ?? 'research',
    before,
    after: parts[0].acceptanceCriteria,
    followUpTaskIds: followUps,
    kept: pick(parts[0]),
    moved: parts.slice(1).map((p, i) => ({ taskId: followUps[i], ...pick(p) })),
    unassignedCriteria: unassigned,
    excludedDecisions,
    droppedDependencies: opts.droppedDependencies ?? [],
    droppedBoundaryRows: droppedBoundaryRows(parentDescription, parts.slice(1)),
  };
}
