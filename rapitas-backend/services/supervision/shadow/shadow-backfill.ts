/**
 * shadow-backfill
 *
 * Drafts and judges the pauses the operator answered before they could be
 * drafted (`missed` rows), from the question as it was before the answer. The
 * operator's answer is used for the verdict only. NOT responsible for waiting
 * pauses, and nothing here is applied to a task.
 */
import { upsertAnswerRecords } from '../answer-records/answer-record-store';
import type { ShadowAnswerDeps } from './shadow-answer';
import { judgedRow } from './shadow-compare';
import { draftShadow } from './shadow-draft';
import { locatePreAnswer } from './shadow-pre-answer';
import {
  answersAfter,
  readShadowRows,
  readTaskRecords,
  updateMissedShadowRow,
  type StoredShadow,
} from './shadow-records';
import { JUDGE_SETTLE_MS, type ShadowDb } from './shadow-types';

/** Temporary outages: nothing is stored, so they never count against the match rate. */
const RETRY_REASONS: ReadonlySet<string> = new Set([
  'model_unavailable',
  'lessons_unavailable',
  'evidence_unavailable',
]);

/** Pause of the last draft; the next pass starts after it so failing rows cannot starve others. */
let lastTriedPauseId = 0;

/** Runs one row's step, turning a failure into null. */
export type Guard = <T>(taskId: number, step: () => Promise<T>) => Promise<T | null>;

/** Draft and judge one missed row; `onDraftStart` fires only when the model is used. */
async function backfillOne(
  db: ShadowDb,
  item: StoredShadow,
  deps: ShadowAnswerDeps,
  onDraftStart: () => void,
): Promise<boolean> {
  const { row } = item;
  const { taskId, pauseTransitionId } = row;
  const now = deps.now ?? new Date();
  const { rows, records } = await readTaskRecords(db, taskId, now);
  const record = records.find((r) => r.key === row.key);
  const pause = rows.find((t) => t.id === pauseTransitionId);
  const { nextPause, answers } = answersAfter(rows, pauseTransitionId);
  if (!record || !pause || answers.length === 0) return false;
  const times = answers.map((t) => t.createdAt.getTime());
  if (now.getTime() - Math.max(...times) < JUDGE_SETTLE_MS) return false;

  const versions = await db.workflowFileVersion.findMany({
    where: { taskId, fileType: 'question' },
    select: { content: true, archivedAt: true },
    orderBy: { archivedAt: 'asc' },
  });
  const current = await db.workflowFile.findFirst({
    where: { taskId, fileType: 'question' },
    select: { content: true },
  });
  const located = locatePreAnswer({
    versions,
    current: current?.content ?? null,
    pausedAt: pause.createdAt,
    firstAnswerAt: new Date(Math.min(...times)),
    hasNextPause: nextPause !== undefined,
  });
  if ('error' in located) {
    await updateMissedShadowRow(db, item, { ...row, preAnswerError: located.error });
    return false;
  }
  const task = await db.task.findUnique({
    where: { id: taskId },
    select: { id: true, workflowStatus: true, themeId: true },
  });
  if (!task) return false;

  onDraftStart();
  const drafted = await draftShadow(
    { content: located.content, taskId, themeId: task.themeId, pause },
    deps,
    RETRY_REASONS,
  );
  if (!drafted) return false;
  // Saved before the verdict is fixed; a failed save leaves the row missed.
  if ((await upsertAnswerRecords(db, [record])).failed > 0) return false;
  const { variants, ...fields } = drafted;
  const judged = judgedRow({ ...row, ...fields, backfilled: true }, variants, record, now);
  return updateMissedShadowRow(db, item, judged);
}

/**
 * Backfill missed rows, starting at most `room` drafts.
 *
 * @param db - Prisma client slice. / クライアント
 * @param deps - Drafting replacements and the clock. / 差し替えと現在時刻
 * @param room - Drafts this pass may still start. / 残りの下書き枠
 * @param guard - Keeps one row's failure from stopping the others. / 失敗の隔離
 * @returns Rows judged by this call. / 判定した件数
 */
export async function backfillShadows(
  db: ShadowDb,
  deps: ShadowAnswerDeps,
  room: number,
  guard: Guard,
): Promise<number> {
  if (room <= 0) return 0;
  const { stored } = await readShadowRows(db);
  const open = stored
    .filter(({ row }) => row.state === 'missed' && !row.variants && !row.preAnswerError)
    .sort((a, b) => a.row.pauseTransitionId - b.row.pauseTransitionId);
  const after = open.filter(({ row }) => row.pauseTransitionId > lastTriedPauseId);
  const upTo = open.filter(({ row }) => row.pauseTransitionId <= lastTriedPauseId);

  let started = 0;
  let judged = 0;
  for (const item of [...after, ...upTo]) {
    if (started >= room) break;
    const done = await guard(item.row.taskId, () =>
      backfillOne(db, item, deps, () => {
        started += 1;
        lastTriedPauseId = item.row.pauseTransitionId;
      }),
    );
    if (done) judged += 1;
  }
  return judged;
}
