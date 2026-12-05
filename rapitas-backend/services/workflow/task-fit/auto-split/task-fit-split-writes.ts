/** 分割の起票、依存と親の更新を通常の分割と専用回答で共有する。 */

import type { Prisma } from '../../../../generated/prisma-postgres';
import { parseSpecArray } from '../../../intake/spec-quality-checker';
import { writeTaskCriteria, type CriteriaWriteDb } from '../../../task/task-criteria-write';
import type { CreateTaskInput } from '../../../task/task-mutations';
import { isExcludedByOperator } from '../../question-timeout/question-hold-record';
import { withDecisions } from '../task-fit-apply';
import { SPLIT_MARKER_PREFIX } from './task-fit-split-judge';
import { assignLeftoverCriteria, withCommonCriteria, type SplitPart } from './task-fit-split-parts';
import type { TaskFitSplitOptions } from './task-fit-split';
import { isSplitChild } from './task-fit-split-judge';
import { TASK_FIT_CAUSES } from '../task-fit-apply';

export const DECISION_SUMMARY = '分割';

type SplitDb = Pick<Prisma.TransactionClient, 'task' | 'workflowTransition' | 'activityLog'>;

type CreateFollowUp = (input: CreateTaskInput) => Promise<{ id: number } | null>;

/** 専用回答の確定前に、後続と依存、親の更新を同じトランザクションで行う。 */
export async function writeSplitInTransaction(
  tx: Prisma.TransactionClient,
  taskId: number,
  proposal: SplitPart[],
  opts: TaskFitSplitOptions,
) {
  const current = await tx.task.findUniqueOrThrow({
    where: { id: taskId },
    select: { description: true, acceptanceCriteria: true },
  });
  const applied = await tx.workflowTransition.findFirst({
    where: { taskId, cause: TASK_FIT_CAUSES.splitApplied },
    select: { id: true },
  });
  if (proposal.length < 2 || isSplitChild(current.description) || applied) {
    throw new Error('この分割案を適用できません');
  }
  const before = parseSpecArray(current.acceptanceCriteria);
  const { parts, unassigned } = prepareParts(proposal, before);
  const followUpTaskIds: number[] = [];
  const created: { id: number; input: CreateTaskInput }[] = [];
  const { insertParentTask } = await import('../../../task/task-create-helpers');
  const { setPrerequisitesInTransaction } = await import('../../../task/task-dependencies');
  const task = await fileFollowUps(tx, taskId, parts, followUpTaskIds, async (input) => {
    const filed = await insertParentTask(tx, input);
    created.push({ id: filed.id, input });
    return filed;
  });
  await linkParts(
    taskId,
    parts,
    followUpTaskIds,
    (id, waits) => setPrerequisitesInTransaction(tx, id, waits),
    true,
  );
  await narrowSplit(tx, taskId, parts[0], opts);
  await finishSplit(tx, taskId, task.autoRunExcluded, parts, followUpTaskIds);
  await tx.workflowTransition.create({
    data: {
      taskId,
      fromStatus: 'research_done',
      toStatus: 'research_done',
      actor: 'system',
      cause: TASK_FIT_CAUSES.splitApplied,
      phase: 'research',
      metadata: JSON.stringify(splitRecord(opts, parts, before, followUpTaskIds, unassigned)),
    },
  });
  return { followUpTaskIds, created };
}

const fileList = (files: string[]) => (files.length > 0 ? files.join('、') : 'なし');

function childDescription(taskId: number, index: number, part: SplitPart, original: string) {
  return [
    `${SPLIT_MARKER_PREFIX}${taskId} / ${index + 1}`,
    '',
    '## このタスクの範囲',
    `- 目的: ${part.title}`,
    `- 範囲: ${part.scope}`,
    `- 対象ファイル: ${fileList(part.files)}`,
    '',
    `## 元のタスク #${taskId} の説明（参考）`,
    original,
  ].join('\n');
}

function decisionText(parts: SplitPart[], ids: number[]): string {
  const [first] = parts;
  if (parts.every((p) => p.files.length === 0)) {
    const rest = ids.map((id) => `#${id}`).join('、');
    return `このタスクは1部目「${first.title}」（${first.scope}）に絞る。残りは ${rest}`;
  }
  const rest = parts
    .slice(1)
    .map((p, i) => `#${ids[i]}「${p.title}」（対象: ${fileList(p.files)}）`)
    .join('、');
  return `このタスクは1部目「${first.title}」（${first.scope}。対象: ${fileList(first.files)}）に絞る。残りは ${rest}`;
}

export async function writeDecisionLine(db: SplitDb, taskId: number, text: string): Promise<void> {
  // Read right before writing so an edit made meanwhile is kept.
  const row = await db.task.findUnique({
    where: { id: taskId },
    select: { description: true },
  });
  if (!row) return;
  await db.task.update({
    where: { id: taskId },
    data: {
      description: withDecisions(row.description ?? '', [{ summary: DECISION_SUMMARY, text }]),
    },
  });
}

export async function fileFollowUps(
  db: SplitDb,
  taskId: number,
  parts: SplitPart[],
  followUps: number[],
  create: CreateFollowUp,
) {
  const task = await db.task.findUnique({
    where: { id: taskId },
    select: {
      description: true,
      themeId: true,
      priority: true,
      projectId: true,
      constraints: true,
      outOfScope: true,
      workspaceId: true,
      autoRunExcluded: true,
    },
  });
  if (!task) throw new Error('task not found');
  const constraints = parseSpecArray(task.constraints);
  const outOfScope = parseSpecArray(task.outOfScope);
  for (const [i, part] of parts.slice(1).entries()) {
    const marker = `${SPLIT_MARKER_PREFIX}${taskId} / ${i + 2}`;
    const existing = await db.task.findFirst({
      where: { description: { contains: marker } },
      select: { id: true, title: true },
    });
    if (existing && existing.title !== part.title) throw new Error(`marker_conflict: ${marker}`);
    const filed =
      existing ??
      (await create({
        title: part.title,
        description: childDescription(taskId, i + 1, part, task.description ?? ''),
        themeId: task.themeId ?? undefined,
        priority: task.priority ?? undefined,
        projectId: task.projectId ?? undefined,
        constraints: constraints.length > 0 ? constraints : undefined,
        outOfScope: outOfScope.length > 0 ? outOfScope : undefined,
        acceptanceCriteria: part.acceptanceCriteria,
      }));
    if (!filed) throw new Error(`could not file part ${i + 2}`);
    followUps.push(filed.id);
    // Out of auto-run until every dependency is in place (lifted at the end).
    await db.task.update({
      where: { id: filed.id },
      data: {
        autoRunExcluded: true,
        ...(task.workspaceId != null ? { workspaceId: task.workspaceId } : {}),
      },
    });
  }
  return task;
}

export function prepareParts(input: SplitPart[], before: string[]) {
  const byPurpose = input.length > 0 && input.every((p) => p.purposeIds.length > 0);
  const leftover = byPurpose
    ? assignLeftoverCriteria(input, before)
    : { parts: input, unassigned: [] };
  const parts = leftover.parts.map((p) => ({
    ...p,
    acceptanceCriteria: withCommonCriteria(p.acceptanceCriteria),
  }));
  return { parts, unassigned: leftover.unassigned };
}

export async function linkParts(
  taskId: number,
  parts: SplitPart[],
  followUps: number[],
  setPrerequisites: typeof import('../../../task/task-dependencies').setPrerequisites,
  strict = false,
) {
  const ids = [taskId, ...followUps];
  for (const [i, part] of parts.entries()) {
    const waits = part.dependsOn.map((j) => ids[j]).filter((id) => id !== undefined);
    if (strict && (waits.length !== part.dependsOn.length || (i === 0 && waits.length > 0))) {
      throw new Error('分割案に無効な依存があります');
    }
    if (i === 0 || waits.length === 0) continue;
    const linked = await setPrerequisites(ids[i], waits);
    if (!linked.ok) throw new Error(`dependency of #${ids[i]} refused`);
  }
}

export async function narrowSplit(
  db: SplitDb,
  taskId: number,
  kept: SplitPart,
  opts: TaskFitSplitOptions,
) {
  const written = await writeTaskCriteria(db as unknown as CriteriaWriteDb, {
    taskId,
    next: { acceptanceCriteria: kept.acceptanceCriteria },
    actor: opts.actor ?? 'system:task-fit',
  });
  if (!written.ok) throw new Error(`criteria refused: ${written.reason}`);
}

export async function finishSplit(
  db: SplitDb,
  taskId: number,
  autoRunExcluded: boolean,
  parts: SplitPart[],
  followUps: number[],
) {
  // A question hold alone must not be inherited by the parts (task 1654).
  if (!(await isExcludedByOperator(db, taskId, autoRunExcluded))) {
    for (const id of followUps) {
      await db.task.update({ where: { id }, data: { autoRunExcluded: false } });
    }
  }
  const text = decisionText(parts, followUps);
  await writeDecisionLine(db, taskId, text);
  return text;
}

const pick = (p: SplitPart) => ({
  purposeIds: p.purposeIds,
  title: p.title,
  scope: p.scope,
  files: p.files,
});

export function splitRecord(
  opts: TaskFitSplitOptions,
  parts: SplitPart[],
  before: string[],
  followUps: number[],
  unassigned: string[],
) {
  return {
    stage: opts.stage ?? 'research',
    before,
    after: parts[0].acceptanceCriteria,
    followUpTaskIds: followUps,
    kept: pick(parts[0]),
    moved: parts.slice(1).map((p, i) => ({ taskId: followUps[i], ...pick(p) })),
    unassignedCriteria: unassigned,
    droppedDependencies: opts.droppedDependencies ?? [],
  };
}
