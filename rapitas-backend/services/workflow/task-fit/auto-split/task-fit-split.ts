/**
 * task-fit-split
 *
 * Files the parts of a split as follow-up tasks (#1614): they carry the
 * description, theme, priority and the common criteria, wait only on what was
 * declared, and stay out of auto-run until the split is complete. Safe to run
 * again: follow-ups are found by their marker. Not responsible for deciding
 * whether to split (task-fit-measure.ts) or for asking (research-criteria-review.ts).
 */
import { prisma } from '../../../../config';
import { createLogger } from '../../../../config/logger';
import { writeTaskCriteria, type CriteriaWriteDb } from '../../../task/task-criteria-write';
import { parseSpecArray } from '../../../intake/spec-quality-checker';
import { recordTaskFit, TASK_FIT_CAUSES, withDecisions } from '../task-fit-apply';
import { hasBeenSplit, isSplitChild, SPLIT_MARKER_PREFIX } from './task-fit-split-judge';
import { undoPartialSplit } from './task-fit-split-undo';
import { isExcludedByOperator } from '../../question-timeout/question-hold-record';
import {
  assignLeftoverCriteria,
  withCommonCriteria,
  type DroppedDependency,
  type SplitPart,
} from './task-fit-split-parts';

const log = createLogger('task-fit-split');

/** Summary of the decision line a split writes into the description. */
const DECISION_SUMMARY = '分割';

/** Outcome of runTaskFitSplit. */
export interface TaskFitSplitResult {
  ok: boolean;
  /** Set when nothing was done because the task must not be split again. */
  skipped?: 'split_child' | 'already_split';
  error?: string;
  followUpTaskIds: number[];
  /** The decision line written, for a caller that writes its own decisions. */
  decision?: { summary: string; text: string };
}

/** Options of runTaskFitSplit. */
export interface TaskFitSplitOptions {
  /** Who narrows the criteria, for the activity record. */
  actor?: string;
  droppedDependencies?: DroppedDependency[];
  /** When the split is made: after research (default) or after the first plan (#1615). */
  stage?: 'research' | 'plan';
}

// One split at a time per task: the HTTP save and the CLI epilogue can both
// reach here, and both would see "not split yet". One backend process, so an
// in-process chain is enough.
const chains = new Map<number, Promise<unknown>>();
function serialized<T>(taskId: number, fn: () => Promise<T>): Promise<T> {
  const run = (chains.get(taskId) ?? Promise.resolve()).then(fn, fn);
  const tail = run.catch(() => undefined);
  chains.set(taskId, tail);
  void tail.then(() => {
    if (chains.get(taskId) === tail) chains.delete(taskId);
  });
  return run;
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

async function writeDecisionLine(taskId: number, text: string): Promise<void> {
  // Read right before writing so an edit made meanwhile is kept.
  const row = await prisma.task.findUnique({
    where: { id: taskId },
    select: { description: true },
  });
  if (!row) return;
  await prisma.task.update({
    where: { id: taskId },
    data: {
      description: withDecisions(row.description ?? '', [{ summary: DECISION_SUMMARY, text }]),
    },
  });
}

async function fileFollowUps(taskId: number, parts: SplitPart[], followUps: number[]) {
  const task = await prisma.task.findUnique({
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
  // NOTE: Imported here so that loading this module (the planner context
  // does) does not pull the whole task service in.
  const { createTask } = await import('../../../task/task-mutations');
  const constraints = parseSpecArray(task.constraints);
  const outOfScope = parseSpecArray(task.outOfScope);
  for (const [i, part] of parts.slice(1).entries()) {
    const marker = `${SPLIT_MARKER_PREFIX}${taskId} / ${i + 2}`;
    const existing = await prisma.task.findFirst({
      where: { description: { contains: marker } },
      select: { id: true, title: true },
    });
    if (existing && existing.title !== part.title) throw new Error(`marker_conflict: ${marker}`);
    const filed =
      existing ??
      (await createTask(prisma, {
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
    await prisma.task.update({
      where: { id: filed.id },
      data: {
        autoRunExcluded: true,
        ...(task.workspaceId != null ? { workspaceId: task.workspaceId } : {}),
      },
    });
  }
  return task;
}

async function split(
  taskId: number,
  input: SplitPart[],
  opts: TaskFitSplitOptions,
): Promise<TaskFitSplitResult> {
  const followUps: number[] = [];
  let before: string[] = [];
  let narrowed = false;
  try {
    const current = await prisma.task.findUnique({
      where: { id: taskId },
      select: { description: true, acceptanceCriteria: true },
    });
    if (!current) throw new Error('task not found');
    if (isSplitChild(current.description))
      return { ok: false, skipped: 'split_child', followUpTaskIds: [] };
    if (await hasBeenSplit(taskId))
      return { ok: false, skipped: 'already_split', followUpTaskIds: [] };
    before = parseSpecArray(current.acceptanceCriteria);
    const byPurpose = input.length > 0 && input.every((p) => p.purposeIds.length > 0);
    const leftover = byPurpose
      ? assignLeftoverCriteria(input, before)
      : { parts: input, unassigned: [] };
    const parts = leftover.parts.map((p) => ({
      ...p,
      acceptanceCriteria: withCommonCriteria(p.acceptanceCriteria),
    }));
    const task = await fileFollowUps(taskId, parts, followUps);
    const { setPrerequisites } = await import('../../../task/task-dependencies');
    const ids = [taskId, ...followUps];
    for (const [i, part] of parts.entries()) {
      const waits = part.dependsOn.map((j) => ids[j]).filter((id) => id !== undefined);
      if (i === 0 || waits.length === 0) continue;
      const linked = await setPrerequisites(ids[i], waits);
      if (!linked.ok) throw new Error(`dependency of #${ids[i]} refused`);
    }
    const written = await writeTaskCriteria(prisma as unknown as CriteriaWriteDb, {
      taskId,
      next: { acceptanceCriteria: parts[0].acceptanceCriteria },
      actor: opts.actor ?? 'system:task-fit',
    });
    if (!written.ok) throw new Error(`criteria refused: ${written.reason}`);
    narrowed = true;
    // A question hold alone must not be inherited by the parts (task 1654).
    if (!(await isExcludedByOperator(prisma, taskId, task.autoRunExcluded))) {
      for (const id of followUps) {
        await prisma.task.update({ where: { id }, data: { autoRunExcluded: false } });
      }
    }
    const text = decisionText(parts, followUps);
    await writeDecisionLine(taskId, text);
    await recordTaskFit(taskId, TASK_FIT_CAUSES.splitApplied, {
      stage: opts.stage ?? 'research',
      before,
      after: parts[0].acceptanceCriteria,
      followUpTaskIds: followUps,
      kept: pick(parts[0]),
      moved: parts.slice(1).map((p, i) => ({ taskId: followUps[i], ...pick(p) })),
      unassignedCriteria: leftover.unassigned,
      droppedDependencies: opts.droppedDependencies ?? [],
    });
    return { ok: true, followUpTaskIds: followUps, decision: { summary: DECISION_SUMMARY, text } };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    log.warn({ err, taskId, followUps }, '[task-fit] split failed — follow-ups stay excluded');
    const restored = await undoPartialSplit(taskId, followUps, narrowed ? before : null);
    await recordTaskFit(taskId, TASK_FIT_CAUSES.splitFailed, {
      stage: opts.stage ?? 'research',
      error,
      followUpTaskIds: followUps,
      ...(narrowed ? { criteriaRestored: restored } : {}),
    });
    return { ok: false, error, followUpTaskIds: followUps };
  }
}

const pick = (p: SplitPart) => ({
  purposeIds: p.purposeIds,
  title: p.title,
  scope: p.scope,
  files: p.files,
});

/**
 * File parts 2.. as follow-ups, link the declared dependencies, then narrow
 * the task to part 1. Never throws; a failure is recorded as split_failed and
 * leaves the follow-ups out of auto-run.
 *
 * @param taskId - Task being split / 分割するタスク
 * @param parts - Parts in filing order; part 0 stays / 起票順の部（0部目が残る）
 * @param opts - Actor and dropped dependencies / 書き手と捨てた依存
 * @returns What was done / 結果
 */
export function runTaskFitSplit(
  taskId: number,
  parts: SplitPart[],
  opts: TaskFitSplitOptions = {},
): Promise<TaskFitSplitResult> {
  if (parts.length < 2) {
    return Promise.resolve({ ok: false, error: 'fewer than two parts', followUpTaskIds: [] });
  }
  return serialized(taskId, () => split(taskId, parts, opts));
}

/**
 * Note a split that failed after an answer in the description, so the task
 * goes on whole and every role can see why.
 *
 * @param taskId - Task id / タスクID
 * @param result - The failed result / 失敗した結果
 */
export async function noteSplitFailure(taskId: number, result: TaskFitSplitResult): Promise<void> {
  const filed = result.followUpTaskIds.map((id) => `#${id}`).join('、');
  const text = `自動の分割に失敗（${result.error ?? '不明'}）。${filed ? `起票済みの ${filed} は自動実行の対象外のまま` : '後続は起票していない'}`;
  await writeDecisionLine(taskId, text).catch((err) =>
    log.warn({ err, taskId }, '[task-fit] could not note the failed split'),
  );
}
