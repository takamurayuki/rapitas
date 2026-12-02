/**
 * github-outage/notices
 *
 * The two once-per-episode notices of the outage gate (task 1731): an episode that lasts past
 * 12 hours (user decision: tell the supervisor and the user once, then a human decides), and the
 * stops / bounces that happened just BEFORE detection (operator decision d4=A: not undone, listed
 * for a manual check). Once-only is decided on the Notification row itself (episodeId in its
 * metadata), so a restart between the write and the state save never notifies twice.
 * Not responsible for detecting the episode (gate.ts).
 */
import { logCycleEvent } from '../../observability';
import { NOTICE_AFTER_MS, PRIOR_LOOKBACK_MS } from './classify';
import {
  getOutageState,
  saveOutageState,
  type Episode,
  type PrMemory,
  type WaitEntry,
} from './state';

export const LONG_OUTAGE_TYPE = 'github_outage_long';
export const PRIOR_STOPS_TYPE = 'github_outage_prior_stops';
const PRIOR_CAUSES = ['auto_merge_exhausted', 'auto_merge_blocked', 'ci_repair', 'verify_repair'];

const jst = (ms: number): string =>
  new Date(ms + 9 * 3_600_000).toISOString().slice(5, 16).replace('T', ' ');

const kindText = (k: Episode['kind']): string => (k === 'outage' ? '障害中' : '障害の疑い');

// NOTE: dynamic import — the watcher's tests mock config/database with a partial client; a
// static import here would pin this module to whatever that mock exposes.
async function db() {
  return (await import('../../../config/database')).prisma;
}

async function createOnce(
  type: string,
  episodeId: string,
  title: string,
  message: string,
): Promise<boolean> {
  const prisma = await db();
  const existing = await prisma.notification.findFirst({
    where: { type, metadata: { contains: `"episodeId":"${episodeId}"` } },
    select: { id: true },
  });
  if (existing) return false;
  await prisma.notification.create({
    data: { type, title, message, link: '/tasks', metadata: JSON.stringify({ episodeId }) },
  });
  return true;
}

/**
 * Notify once when the episode has lasted longer than 12 hours.
 *
 * @param ep - Current episode / 現在の期間
 * @param waiting - Tasks held by the gate / 待っているタスク
 * @param capped - PRs taken out of the suspicion after the re-kick cap / 起こし直しの上限で外した PR
 * @param now - Epoch ms / 現在時刻
 * @returns True when the notice was created by this call / この呼び出しで作ったら true
 */
export async function notifyLongOutageOnce(
  ep: Episode,
  waiting: WaitEntry[],
  capped: PrMemory[],
  now: number,
): Promise<boolean> {
  if (ep.notifiedAt || now - ep.startedAt <= NOTICE_AFTER_MS) return false;
  try {
    const lines = [
      `GitHub の${kindText(ep.kind)}が12時間を超えて続いています（${jst(ep.startedAt)} から）。`,
      `理由: ${ep.reasons.join(' / ') || '不明'}`,
      `待っているタスク: ${waiting.map((w) => `#${w.taskId} PR #${w.prNumber}`).join('、') || 'なし'}`,
      `起こし直しの上限で外した PR: ${capped.map((p) => `#${p.taskId} PR #${p.prNumber}`).join('、') || 'なし'}`,
      '自動では差し戻しもマージもしていません。この先の扱いを判断してください。',
    ];
    const created = await createOnce(
      LONG_OUTAGE_TYPE,
      ep.id,
      'GitHub の障害が12時間を超えています',
      lines.join('\n'),
    );
    ep.notifiedAt = now;
    saveOutageState();
    if (created) {
      logCycleEvent('github.outage_long', {
        msg: lines[0],
        episodeId: ep.id,
        kind: ep.kind,
        waiting: waiting.map((w) => w.taskId),
      });
    }
    return created;
  } catch {
    return false; // retried next tick: notifiedAt stays unset
  }
}

/**
 * At recovery, list the stops and bounces recorded shortly before the episode was detected.
 *
 * @param ep - The episode that just recovered / 復旧した期間
 * @returns True when the notice was created by this call / この呼び出しで作ったら true
 */
export async function notifyPriorStopsOnce(ep: Episode): Promise<boolean | null> {
  try {
    const prisma = await db();
    const rows = await prisma.workflowTransition.findMany({
      where: {
        cause: { in: PRIOR_CAUSES },
        createdAt: { gte: new Date(ep.startedAt - PRIOR_LOOKBACK_MS), lt: new Date(ep.startedAt) },
      },
      select: { taskId: true, cause: true, createdAt: true },
      orderBy: { createdAt: 'asc' },
    });
    if (rows.length === 0) return false;
    const list = rows.map((r) => `#${r.taskId} ${r.cause}（${jst(r.createdAt.getTime())}）`);
    return await createOnce(
      PRIOR_STOPS_TYPE,
      ep.id,
      'GitHub の障害の検知前に止まったタスクがあります',
      [
        `GitHub の${kindText(ep.kind)}（${jst(ep.startedAt)} から）は復旧しました。`,
        '検知より前の30分に、次の停止・差し戻しが記録されています。障害が原因かを確かめて戻してください。',
        ...list,
      ].join('\n'),
    );
  } catch {
    return null; // 読み取り・書き込み失敗は「通知不要」と区別して再試行する。
  }
}

/** 復旧済みの期間を、通知成功または対象なしの確認まで保持する。 */
export async function retryRecoveryNotices(): Promise<void> {
  const s = getOutageState();
  for (const ep of [...s.pendingRecoveryNotices]) {
    if ((await notifyPriorStopsOnce(ep)) === null) continue;
    s.pendingRecoveryNotices = s.pendingRecoveryNotices.filter((p) => p.id !== ep.id);
    saveOutageState();
  }
}
