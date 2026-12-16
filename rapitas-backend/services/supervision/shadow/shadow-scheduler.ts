/**
 * shadow-scheduler
 *
 * The periodic pass of the shadow answers: judge the pending rows whose pause
 * was answered, count the pauses answered before they could be drafted, draft
 * the waiting ones, then draft the missed ones with what is left of the draft
 * limit, and finally run the delegation step when one is supplied. One failing
 * pause never stops the others. NOT responsible for the drafting, verdict or
 * delegation rules themselves.
 */
import { createLogger } from '../../../config/logger';
import { upsertAnswerRecords } from '../answer-records/answer-record-store';
import { generateShadowAnswer, type ShadowAnswerDeps } from './shadow-answer';
import { backfillShadows } from './shadow-backfill';
import { judgedRow } from './shadow-compare';
import {
  answersAfter,
  argumentsFor,
  createShadowRowOnce,
  fixShadowRow,
  readShadowRows,
  readTaskRecords,
  type StoredShadow,
} from './shadow-records';
import {
  JUDGE_SETTLE_MS,
  SHADOW_ANSWER_CAPABILITY,
  type ShadowClosedReason,
  type ShadowDb,
} from './shadow-types';

const log = createLogger('supervision:shadow-answers');

const INTERVAL_MS = 60_000;
/** Pauses drafted per pass, waiting and missed together: each costs two model calls. */
const GENERATE_LIMIT = 3;
const MISSED_WINDOW_MS = 24 * 60 * 60_000;

/** Pass replacements: the drafting ones, and the delegation step run at the end. */
export interface ShadowPassDeps extends ShadowAnswerDeps {
  /**
   * Task 1746: answers the questions of delegated kinds from the drafts. Absent
   * in tests that only cover the shadow answers, so they behave as before.
   */
  delegation?: (db: ShadowDb, now: Date) => Promise<unknown>;
}

/** Waiting task of the last draft; the next pass starts after it so failing ones cannot starve others. */
let lastDraftedTaskId = 0;

export interface PassResult {
  judged: number;
  closed: number;
  missed: number;
  generated: number;
  /** Missed pauses drafted and judged afterwards. */
  backfilled: number;
}

/** Fix one pending row if its pause has been answered or never will be. */
async function judgeOne(db: ShadowDb, { id, row }: StoredShadow, now: Date) {
  const close = async (closedReason: ShadowClosedReason) =>
    (await fixShadowRow(db, id, { ...row, state: 'closed', closedReason })) ? 'closed' : null;
  const { rows, records } = await readTaskRecords(db, row.taskId, now);
  const task = await db.task.findUnique({ where: { id: row.taskId }, select: { id: true } });
  if (!task) return close('task_missing');
  const { nextPause, answers } = answersAfter(rows, row.pauseTransitionId);
  if (answers.length === 0) return nextPause ? close('superseded') : null;
  const lastAnswer = Math.max(...answers.map((t) => t.createdAt.getTime()));
  if (now.getTime() - lastAnswer < JUDGE_SETTLE_MS) return null;
  const record = records.find((r) => r.key === row.key);
  if (!record) return close('auto_answered');
  if (!row.variants) return null;
  // Saved before the verdict is fixed; a failed save leaves the row to the next pass.
  if ((await upsertAnswerRecords(db, [record])).failed > 0) return null;
  const fixed = await fixShadowRow(db, id, judgedRow(row, row.variants, record, now));
  return fixed ? 'judged' : null;
}

/** Whether the pause already has a shadow row. */
async function hasRow(db: ShadowDb, taskId: number, pauseTransitionId: number) {
  const rows = await db.assistantAction.findMany({
    where: { capabilityId: SHADOW_ANSWER_CAPABILITY, taskId },
    select: { id: true, argumentsJson: true, resultJson: true },
  });
  const args = argumentsFor(`pause:${pauseTransitionId}`);
  return rows.some((r) => r.argumentsJson === args);
}

/** Count a recent pause the operator answered before it was drafted. */
async function recordMissed(db: ShadowDb, taskId: number, pauseId: number, now: Date) {
  if (await hasRow(db, taskId, pauseId)) return false;
  const { rows, records } = await readTaskRecords(db, taskId, now);
  const record = records.find((r) => r.pauseTransitionId === pauseId);
  const pause = rows.find((t) => t.id === pauseId);
  if (!record || !pause) return false;
  if (now.getTime() - new Date(record.answeredAt).getTime() < JUDGE_SETTLE_MS) return false;
  if ((await upsertAnswerRecords(db, [record])).failed > 0) return false;
  const result = await createShadowRowOnce(db, {
    version: 1,
    key: record.key,
    taskId,
    pauseTransitionId: pauseId,
    pausedAt: pause.createdAt.toISOString(),
    state: 'missed',
    questionSha256: null,
    questionIds: record.questions?.map((q) => q.id) ?? [],
    category: record.category,
    freeText: false,
    needsHuman: false,
    bodyTruncated: false,
    variants: null,
    verdicts: null,
    closedReason: null,
    answeredAt: record.answeredAt,
    judgedAt: null,
  });
  return result === 'created';
}

/** Run `step`, logging instead of throwing so the other pauses still run. */
async function guarded<T>(taskId: number, step: () => Promise<T>): Promise<T | null> {
  try {
    return await step();
  } catch (err) {
    log.warn({ err, taskId }, '[shadow-answers] a pause failed — the next pass retries');
    return null;
  }
}

/**
 * One pass. The cheap steps run first, so a slow model never delays a verdict.
 *
 * @param db - Prisma client slice. / クライアント
 * @param deps - Drafting replacements, delegation step and the clock. / 差し替えと現在時刻
 * @returns What the pass wrote. / 書き込んだ件数
 */
export async function runShadowPass(db: ShadowDb, deps: ShadowPassDeps = {}): Promise<PassResult> {
  const now = deps.now ?? new Date();
  const result: PassResult = { judged: 0, closed: 0, missed: 0, generated: 0, backfilled: 0 };

  const { stored } = await readShadowRows(db, { pendingOnly: true });
  for (const item of stored) {
    const done = await guarded(item.row.taskId, () => judgeOne(db, item, now));
    if (done) result[done] += 1;
  }

  const recent = await db.workflowTransition.findMany({
    where: {
      toStatus: 'awaiting_question',
      createdAt: { gte: new Date(now.getTime() - MISSED_WINDOW_MS) },
    },
    orderBy: { id: 'asc' },
  });
  for (const p of recent) {
    if (await guarded(p.taskId, () => recordMissed(db, p.taskId, p.id, now))) result.missed += 1;
  }

  const waiting = await db.task.findMany({
    where: { workflowStatus: 'awaiting_question', status: { notIn: ['done', 'cancelled'] } },
    select: { id: true, workflowStatus: true, themeId: true },
    orderBy: { id: 'asc' },
  });
  const inTurn = [
    ...waiting.filter((t) => t.id > lastDraftedTaskId),
    ...waiting.filter((t) => t.id <= lastDraftedTaskId),
  ];
  // Counted when a draft starts: a failed or discarded draft has called the model too.
  let started = 0;
  for (const task of inTurn) {
    if (started >= GENERATE_LIMIT) break;
    const onDraftStart = () => {
      started += 1;
      lastDraftedTaskId = task.id;
    };
    const outcome = await guarded(task.id, async () => {
      const pauses = await db.workflowTransition.findMany({
        where: { taskId: task.id, toStatus: 'awaiting_question' },
        orderBy: { id: 'asc' },
      });
      const pause = pauses[pauses.length - 1];
      if (!pause || (await hasRow(db, task.id, pause.id))) return null;
      return generateShadowAnswer(db, task.id, pause.id, { ...deps, onDraftStart });
    });
    if (outcome === 'created') result.generated += 1;
  }
  result.backfilled = await backfillShadows(db, deps, GENERATE_LIMIT - started, guarded);
  if (deps.delegation) {
    // Last, so a draft made in this pass can be applied in the same pass.
    await deps
      .delegation(db, now)
      .catch((err) =>
        log.warn({ err }, '[shadow-answers] delegation step failed — the next pass retries'),
      );
  }
  return result;
}

let inFlight: Promise<PassResult> | null = null;

/**
 * Run a pass, never two at once in this process.
 *
 * @param db - Prisma client slice. / クライアント
 * @param deps - Drafting replacements and delegation step. / 差し替え
 * @returns The running pass when one is already underway. / 実行中の見回り
 */
export function syncShadowAnswers(db: ShadowDb, deps: ShadowPassDeps = {}): Promise<PassResult> {
  inFlight ??= runShadowPass(db, deps).finally(() => {
    inFlight = null;
  });
  return inFlight;
}

async function productionPass(): Promise<unknown> {
  const { prisma } = await import('../../../config/database');
  return syncShadowAnswers(prisma as unknown as ShadowDb, {
    delegation: async (db, now) => {
      const { runDelegationPass } = await import('../delegation/delegation-pass');
      const { productionApplyAnswer } = await import('../delegation/delegation-apply');
      return runDelegationPass(db, { applyAnswer: productionApplyAnswer, now });
    },
  });
}

let timer: ReturnType<typeof setInterval> | null = null;

/**
 * Start the periodic pass (one now, then every minute); a failed pass never
 * stops the timer.
 *
 * @param intervalMs - Period. / 周期
 * @param run - The pass (tests replace it). / 見回り
 */
export function startShadowAnswerScheduler(
  intervalMs: number = INTERVAL_MS,
  run: () => Promise<unknown> = productionPass,
): void {
  if (timer) return;
  const tick = () => {
    run().catch((err) => log.warn({ err }, '[shadow-answers] pass failed — the next one retries'));
  };
  tick();
  timer = setInterval(tick, intervalMs);
}

/** Stop the periodic pass. */
export function stopShadowAnswerScheduler(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
