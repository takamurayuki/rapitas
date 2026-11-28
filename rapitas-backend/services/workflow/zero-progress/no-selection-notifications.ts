/**
 * no-selection-notifications
 *
 * The two operator notifications of the no-selection watch (stall / parked), each sent at most
 * once per window per theme. Not responsible for deciding which one applies.
 */
import { prisma } from '../../../config/database';
import { createNotification } from '../../communication/notification-service';

/** Re-notify window for the same theme. */
const RENOTIFY_WINDOW_MS = 6 * 60 * 60 * 1000;

const NOTIFY_TITLE = '自動実行が前進していません';

/** Separate title: a parked theme is waiting for a person, not malfunctioning. */
const PARKED_TITLE = '自動実行が人の対応を待っています';

/**
 * Tell the operator the theme is waiting on them, at most once per window.
 *
 * A separate title and link from the stall notification on purpose: "auto-run
 * is not progressing" sends someone to debug the scheduler, and here the
 * scheduler is doing exactly the right thing.
 *
 * @param themeId - Parked theme. / 対象テーマ
 * @param pending - Non-terminal tasks, all of them held. / 保留中の件数
 * @param nowMs - Current time (ms). / 現在時刻
 */
export async function notifyParkedOncePerWindow(
  themeId: number,
  pending: number,
  nowMs: number,
): Promise<void> {
  // NOTE: `/themes?edit=<id>` opens this theme on the theme list. `/themes/<id>`
  // has no frontend page and every click on the notification was a 404
  // (2026-11-24). The id stays in the link: the once-per-window lookup keys on it.
  const link = `/themes?edit=${themeId}`;
  const recent = await prisma.notification
    .findFirst({
      where: { link, title: PARKED_TITLE, createdAt: { gt: new Date(nowMs - RENOTIFY_WINDOW_MS) } },
      select: { id: true },
    })
    .catch(() => null);
  if (recent) return;
  await createNotification({
    type: 'system',
    title: PARKED_TITLE,
    message:
      `テーマ #${themeId} は残り ${pending} 件のタスクすべてが保留（自動実行の対象外・無効化・halt）` +
      `または回答待ちのため、選定できるタスクがありません。系の不具合ではなく、人の判断を待っている状態です。` +
      `保留の解除、または質問への回答をしてください。`,
    link,
    metadata: { themeId, pending, reason: 'all_work_held_or_awaiting_answer' },
  }).catch(() => {});
}

/**
 * Surface the stall to the operator, at most once per window per theme.
 * Uses a plain system notification (same mechanism as the reconciler's orphan
 * flag) so a brand-new signal needs no i18n catalogue entry to reach a human.
 *
 * @param themeId - Stalled theme. / 対象テーマ
 * @param stalledMinutes - How long the state has persisted. / 継続時間(分)
 * @param nowMs - Current time (ms). / 現在時刻
 */
export async function notifyOncePerWindow(
  themeId: number,
  stalledMinutes: number,
  nowMs: number,
): Promise<void> {
  // NOTE: `/themes?edit=<id>` opens this theme on the theme list. `/themes/<id>`
  // has no frontend page and every click on the notification was a 404
  // (2026-11-24). The id stays in the link: the once-per-window lookup keys on it.
  const link = `/themes?edit=${themeId}`;
  const recent = await prisma.notification
    .findFirst({
      where: { link, title: NOTIFY_TITLE, createdAt: { gt: new Date(nowMs - RENOTIFY_WINDOW_MS) } },
      select: { id: true },
    })
    .catch(() => null);
  if (recent) return;
  await createNotification({
    type: 'system',
    title: NOTIFY_TITLE,
    message:
      `テーマ #${themeId} は「実行中」を報告していますが、${stalledMinutes} 分間タスクを 1 件も選定しておらず、` +
      `発行できるキュー項目も実行中のエージェントもありません。前進が止まっています。` +
      `未終了のキュー項目を確認してください（halt / blocked のタスクの残骸が同時実行枠を占有していることがあります）。`,
    link,
    metadata: { themeId, stalledMinutes, reason: 'running_without_selection' },
  }).catch(() => {});
}
