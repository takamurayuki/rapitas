/** 分割の起票、依存と親の更新を通常の分割と専用回答で共有する。 */

import type { Prisma } from '../../../../generated/prisma-postgres';
import { DEFAULT_SPLIT_CONSTRAINTS } from '../../../memory/idea-task-spec';
import { inheritGoalLink } from '../../../task/parent-goal-fields';
import { parseSpecArray } from '../../../intake/spec-quality-checker';
import { writeTaskCriteria, type CriteriaWriteDb } from '../../../task/task-criteria-write';
import type { CreateTaskInput } from '../../../task/task-mutations';
import { isExcludedByOperator } from '../../question-timeout/question-hold-record';
import type { FitDecision } from '../task-fit';
import { TASK_FIT_CAUSES, withDecisions } from '../task-fit-apply';
import {
  childDescription,
  decisionText,
  withBoundaryCriterion,
  parentExclusion,
  readFitDecisions,
  type ParentExclusion,
} from './inherit';
import { isSplitChild, SPLIT_MARKER_PREFIX } from './task-fit-split-judge';
import { assignLeftoverCriteria, withCommonCriteria, type SplitPart } from './task-fit-split-parts';
import type { TaskFitSplitOptions } from './task-fit-split';
import {
  alignPartsToWording,
  ownShareCriterion,
  readCriteriaRewrite,
  type CriteriaRewrite,
} from './wording';
import { splitRecord } from './task-fit-split-record';

export { splitRecord };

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
  const rewrite = await readCriteriaRewrite(tx, taskId);
  const { parts, unassigned } = prepareParts(proposal, before, rewrite);
  const followUpTaskIds: number[] = [];
  const created: { id: number; input: CreateTaskInput }[] = [];
  const { insertParentTask } = await import('../../../task/task-create-helpers');
  const { setPrerequisitesInTransaction } = await import('../../../task/task-dependencies');
  const decisions = await readFitDecisions(taskId, tx);
  const task = await fileFollowUps(tx, taskId, parts, followUpTaskIds, decisions, async (input) => {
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
  const { excluded } = await finishSplit(
    tx,
    taskId,
    task.autoRunExcluded,
    parts,
    followUpTaskIds,
    decisions,
    (id, waits) => setPrerequisitesInTransaction(tx, id, waits),
  );
  await tx.workflowTransition.create({
    data: {
      taskId,
      fromStatus: 'research_done',
      toStatus: 'research_done',
      actor: 'system',
      cause: TASK_FIT_CAUSES.splitApplied,
      phase: 'research',
      metadata: JSON.stringify(
        splitRecord(
          opts,
          parts,
          before,
          followUpTaskIds,
          unassigned,
          excluded,
          current.description,
        ),
      ),
    },
  });
  return { followUpTaskIds, created };
}

export async function writeDecisionLine(
  db: SplitDb,
  taskId: number,
  text: string,
  // Applies what the split excludes in the same write as the line.
  rewrite: ParentExclusion['description'] = (current, write) => write(current),
): Promise<void> {
  // Read right before writing so an edit made meanwhile is kept.
  const row = await db.task.findUnique({
    where: { id: taskId },
    select: { description: true },
  });
  if (!row) return;
  await db.task.update({
    where: { id: taskId },
    data: {
      description: rewrite(row.description ?? '', (body) =>
        withDecisions(body, [{ summary: DECISION_SUMMARY, text }]),
      ),
    },
  });
}

export async function fileFollowUps(
  db: SplitDb,
  taskId: number,
  parts: SplitPart[],
  followUps: number[],
  decisions: FitDecision[],
  create: CreateFollowUp,
) {
  const task = await db.task.findUnique({
    where: { id: taskId },
    select: {
      description: true,
      themeId: true,
      priority: true,
      projectId: true,
      milestoneId: true,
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
        description: childDescription(
          taskId,
          i + 1,
          part,
          task.description ?? '',
          decisions,
          part.boundaryRows,
        ),
        // With goals and criteria, intake derives nothing from the embedded
        // parent text, which would bring in the other parts' criteria (#1661).
        goals: [part.scope],
        themeId: task.themeId ?? undefined,
        priority: task.priority ?? undefined,
        ...inheritGoalLink(task),
        constraints: constraints.length > 0 ? constraints : DEFAULT_SPLIT_CONSTRAINTS,
        outOfScope: outOfScope.length > 0 ? outOfScope : undefined,
        acceptanceCriteria: withBoundaryCriterion(part.acceptanceCriteria, task.description, part),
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

export function prepareParts(
  input: SplitPart[],
  before: string[],
  rewrite: CriteriaRewrite | null = null,
) {
  const byPurpose = input.length > 0 && input.every((p) => p.purposeIds.length > 0);
  const leftover = byPurpose
    ? assignLeftoverCriteria(alignPartsToWording(input, before, rewrite), before)
    : { parts: input, unassigned: [] };
  const parts = leftover.parts.map((p, i) => {
    // A part whose every sentence was dropped as stale must still say its job.
    const emptied = p.acceptanceCriteria.length === 0 && input[i].acceptanceCriteria.length > 0;
    return {
      ...p,
      acceptanceCriteria: withCommonCriteria(
        emptied ? [ownShareCriterion(p.title)] : p.acceptanceCriteria,
      ),
    };
  });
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

/**
 * Release the parts into auto-run and write the split's decision line.
 *
 * @param db - Prisma client or transaction client / Prismaクライアント
 * @param taskId - The task that was split / 分割元タスク
 * @param autoRunExcluded - The task's exclusion flag / 分割元の除外フラグ
 * @param parts - All parts, the kept one first / 全パート（先頭が残す側）
 * @param followUps - Ids of the filed parts 2.. / 起票した後続のID
 * @param decisions - Recorded fit decisions / 記録済みの判断
 * @param setPrerequisites - Writes a task's full prerequisite set / 依存の全体を書く関数
 * @returns The decision text and what the task excluded / 判断の文と除外した範囲
 * @throws {Error} When a part could not be made to wait for an excluded task / 待ちの登録が拒否された時
 */
export async function finishSplit(
  db: SplitDb,
  taskId: number,
  autoRunExcluded: boolean,
  parts: SplitPart[],
  followUps: number[],
  decisions: FitDecision[],
  setPrerequisites: (id: number, waits: number[]) => Promise<{ ok: boolean }>,
) {
  // NOTE: A person's exclusion of the task used to be copied onto the parts, and no writer
  // lifted the copy when the task was released or done (2324 stayed out after 2319 merged).
  // The parts now wait for the task instead, so they become selectable when it is done.
  // A question hold alone was never inherited (task 1654) and adds no wait.
  if (await isExcludedByOperator(db, taskId, autoRunExcluded)) {
    const ids = [taskId, ...followUps];
    for (const [i, id] of followUps.entries()) {
      const declared = parts[i + 1].dependsOn.map((j) => ids[j]).filter((x) => x !== undefined);
      const waits = [...new Set([...declared, taskId])];
      const linked = await setPrerequisites(id, waits);
      if (!linked.ok) throw new Error(`wait of #${id} on excluded #${taskId} refused`);
    }
  }
  for (const id of followUps) {
    await db.task.update({ where: { id }, data: { autoRunExcluded: false } });
  }
  const text = decisionText(parts, followUps);
  const exclusion = parentExclusion(parts, followUps, decisions);
  await writeDecisionLine(db, taskId, text, exclusion.description);
  return { text, excluded: exclusion.excluded };
}
