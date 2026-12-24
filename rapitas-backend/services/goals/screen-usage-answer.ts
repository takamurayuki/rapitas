/**
 * screen-usage-answer
 *
 * Reads the state of a task's 14-day follow-up and applies the person's answer, their
 * approval of the proposed redo (which files one task) or their dismissal (#2285). The
 * reason is stored and copied as written; it is never read for meaning. Not responsible
 * for who may call these (the route checks the source).
 */
import { createLogger } from '../../config/logger';
import { ConflictError, ValidationError } from '../../middleware/error-handler';
import type { PrismaInstance } from '../notes/note-record';
import { insertParentTask } from '../task/task-create-helpers';
import type { CreateTaskInput } from '../task/task-mutation.types';
import {
  SCREEN_USAGE_ACTIONS,
  SCREEN_USAGE_CHOICES,
  readScreenUsage,
  resolveDb,
  writeScreenUsage,
  type ScreenUsageRecords,
} from './screen-usage-store';

const log = createLogger('services:goals:screen-usage-answer');

/** Longest reason accepted, in characters. */
export const SCREEN_USAGE_REASON_MAX = 2000;

/** Replaceable dependencies; each defaults to the real one. */
export interface ScreenUsageDeps {
  db?: PrismaInstance;
  /** Runs after the filed task was committed (behaviour record, mode, notification). */
  finish?: (db: PrismaInstance, id: number, input: CreateTaskInput) => Promise<unknown>;
}

/** What the task detail shows. */
export interface ScreenUsageView {
  state: 'none' | 'asked' | 'proposal' | 'closed';
  title: string;
  answer: ScreenUsageRecords['answer'];
  filedTaskId: number | null;
}

function toView(title: string, records: ScreenUsageRecords): ScreenUsageView {
  const { asked, answer, filedTaskId, dismissed } = records;
  const proposed =
    !!answer && answer.choice !== 'useful' && answer.reason.trim() !== '' && !dismissed;
  const state = !asked
    ? 'none'
    : !answer
      ? 'asked'
      : proposed && filedTaskId === null
        ? 'proposal'
        : 'closed';
  return { state, title, answer, filedTaskId };
}

async function load(db: PrismaInstance, taskId: number) {
  const task = await db.task.findUnique({
    where: { id: taskId },
    select: { id: true, title: true, themeId: true, projectId: true },
  });
  const records = task ? await readScreenUsage(db, taskId) : null;
  return task && records ? { task, records } : null;
}

/**
 * The follow-up of a task, `none` when it was never asked or the task is gone.
 *
 * @param taskId - Task / タスク
 * @param deps - Replaceable dependencies / 差し替える依存
 * @returns The state to show / 表示する状態
 */
export async function getScreenUsage(
  taskId: number,
  deps: ScreenUsageDeps = {},
): Promise<ScreenUsageView> {
  const found = await load(await resolveDb(deps.db), taskId);
  if (!found) return { state: 'none', title: '', answer: null, filedTaskId: null };
  return toView(found.task.title, found.records);
}

// NOTE: Every write below is a read followed by a write without a unique key, so they run
// one after another (the backend is a single process).
let queue: Promise<unknown> = Promise.resolve();
function serialized<T>(work: () => Promise<T>): Promise<T> {
  const next = queue.then(work);
  queue = next.catch(() => {});
  return next;
}

/**
 * Record the one answer of a task.
 *
 * @param taskId - Task / タスク
 * @param choice - One of the three answers, unchecked / 選んだ答え
 * @param reason - Free text, unchecked / 理由
 * @param deps - Replaceable dependencies / 差し替える依存
 * @returns The new state / 新しい状態
 * @throws {ValidationError} Unknown answer or too long a reason / 値が不正
 * @throws {ConflictError} Not asked yet, or already answered / 未通知・回答済み
 */
export function answerScreenUsage(
  taskId: number,
  choice: unknown,
  reason: unknown,
  deps: ScreenUsageDeps = {},
): Promise<ScreenUsageView> {
  const picked = SCREEN_USAGE_CHOICES.find((c) => c === choice);
  if (!picked) return Promise.reject(new ValidationError('答えを3つから1つ選んでください'));
  const text = reason ?? '';
  if (typeof text !== 'string' || text.length > SCREEN_USAGE_REASON_MAX) {
    return Promise.reject(
      new ValidationError(`理由は${SCREEN_USAGE_REASON_MAX}字以内の文章にしてください`),
    );
  }
  return serialized(async () => {
    const db = await resolveDb(deps.db);
    const found = await load(db, taskId);
    if (!found?.records.asked) throw new ConflictError('このタスクには問いが出ていません');
    if (found.records.answer) throw new ConflictError('答えは1回だけです');
    const answer = { choice: picked, reason: text };
    await writeScreenUsage(db, found.task, SCREEN_USAGE_ACTIONS.answered, answer);
    return toView(found.task.title, { ...found.records, answer });
  });
}

function redoInput(
  task: { id: number; title: string; themeId: number | null; projectId: number | null },
  answer: NonNullable<ScreenUsageRecords['answer']>,
): CreateTaskInput {
  const label = answer.choice === 'unused' ? '使っていない' : '使ったが不便';
  return {
    title: `作り直し: ${task.title}`,
    description: `タスク #${task.id} の画面を出して14日後の問いに「${label}」と回答がありました。\n\n理由:\n${answer.reason}`,
    status: 'todo',
    ...(task.themeId !== null ? { themeId: task.themeId } : {}),
    ...(task.projectId !== null ? { projectId: task.projectId } : {}),
    goals: [`「${label}」の理由を解消する`],
    constraints: ['画面の見え方や動きを変える前にモックを選んでもらう'],
  };
}

/**
 * File the proposed redo. A second approval returns the same task and files nothing.
 *
 * @param taskId - Task the question was about / 元のタスク
 * @param deps - Replaceable dependencies / 差し替える依存
 * @returns The filed task / 起票したタスク
 * @throws {ConflictError} There is no proposal to approve / 提案が無い
 */
export function approveScreenUsageRedo(
  taskId: number,
  deps: ScreenUsageDeps = {},
): Promise<{ taskId: number }> {
  return serialized(async () => {
    const db = await resolveDb(deps.db);
    const found = await load(db, taskId);
    const filed = found?.records.filedTaskId;
    if (filed) return { taskId: filed };
    const view = found ? toView(found.task.title, found.records) : null;
    if (!found || view?.state !== 'proposal' || !view.answer) {
      throw new ConflictError('承認できる提案がありません');
    }
    const input = redoInput(found.task, view.answer);
    // NOTE: One transaction, so a failure leaves neither a task without its record nor a
    // record without its task. createParentTask is not used: it may open its own.
    const created = await db.$transaction(async (tx) => {
      const task = await insertParentTask(tx, input);
      await writeScreenUsage(tx, found.task, SCREEN_USAGE_ACTIONS.filed, { newTaskId: task.id });
      return task;
    });
    const finish =
      deps.finish ??
      (async (client: PrismaInstance, id: number, filedInput: CreateTaskInput) =>
        (await import('../task/task-mutations')).finishSplitTaskCreation(client, id, filedInput));
    await finish(db, created.id, input).catch((err) =>
      log.warn({ err, taskId: created.id }, '[screen-usage] Filed; follow-up publication failed'),
    );
    return { taskId: created.id };
  });
}

/**
 * Close the proposal without filing anything.
 *
 * @param taskId - Task the question was about / 元のタスク
 * @param deps - Replaceable dependencies / 差し替える依存
 * @returns The new state / 新しい状態
 * @throws {ConflictError} There is no proposal to dismiss / 提案が無い
 */
export function dismissScreenUsageRedo(
  taskId: number,
  deps: ScreenUsageDeps = {},
): Promise<ScreenUsageView> {
  return serialized(async () => {
    const db = await resolveDb(deps.db);
    const found = await load(db, taskId);
    if (!found || toView(found.task.title, found.records).state !== 'proposal') {
      throw new ConflictError('見送る提案がありません');
    }
    await writeScreenUsage(db, found.task, SCREEN_USAGE_ACTIONS.dismissed);
    return toView(found.task.title, { ...found.records, dismissed: true });
  });
}
