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
import { parseSpecArray } from '../../../intake/spec-quality-checker';
import { recordTaskFit, TASK_FIT_CAUSES } from '../task-fit-apply';
import { readFitDecisions } from './inherit';
import { hasBeenSplit, isSplitChild } from './task-fit-split-judge';
import { undoPartialSplit } from './task-fit-split-undo';
import type { DroppedDependency, SplitPart } from './task-fit-split-parts';
import {
  DECISION_SUMMARY,
  fileFollowUps,
  finishSplit,
  linkParts,
  narrowSplit,
  prepareParts,
  splitRecord,
  writeDecisionLine,
} from './task-fit-split-writes';
import { readCriteriaRewrite } from './wording';

const log = createLogger('task-fit-split');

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
export function serializeTaskFitSplit<T>(taskId: number, fn: () => Promise<T>): Promise<T> {
  const run = (chains.get(taskId) ?? Promise.resolve()).then(fn, fn);
  const tail = run.catch(() => undefined);
  chains.set(taskId, tail);
  void tail.then(() => {
    if (chains.get(taskId) === tail) chains.delete(taskId);
  });
  return run;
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
    // Read before filing: a failed read must not leave follow-ups behind.
    const decisions = await readFitDecisions(taskId);
    const rewrite = await readCriteriaRewrite(prisma, taskId);
    const { parts, unassigned } = prepareParts(input, before, rewrite);
    const { createTask } = await import('../../../task/task-mutations');
    const task = await fileFollowUps(prisma, taskId, parts, followUps, decisions, (input) =>
      createTask(prisma, input),
    );
    const { setPrerequisites } = await import('../../../task/task-dependencies');
    await linkParts(taskId, parts, followUps, setPrerequisites);
    await narrowSplit(prisma, taskId, parts[0], opts);
    narrowed = true;
    const { text, excluded } = await finishSplit(
      prisma,
      taskId,
      task.autoRunExcluded,
      parts,
      followUps,
      decisions,
      setPrerequisites,
    );
    await recordTaskFit(
      taskId,
      TASK_FIT_CAUSES.splitApplied,
      splitRecord(opts, parts, before, followUps, unassigned, excluded, current.description),
    );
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
  return serializeTaskFitSplit(taskId, () => split(taskId, parts, opts));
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
  await writeDecisionLine(prisma, taskId, text).catch((err) =>
    log.warn({ err, taskId }, '[task-fit] could not note the failed split'),
  );
}
