/**
 * status-answer.awaiting-approval.test
 *
 * ラピ's running-status answer lists the plan approval waits (task 1738): with their reason,
 * without the tasks that hold a slot, and never reading a failed lookup as "none".
 */
import { describe, expect, test } from 'bun:test';
import { answerStatus } from './status-answer';
import { ago, source, text } from './status-source.fixture';

const ask = async (f: Parameters<typeof source>[0]) => {
  const answer = await answerStatus(source(f), { focus: 'running', taskId: null });
  return { answer, section: answer.sections.find((s) => s.key === 'awaitingApproval') };
};

const wait = (taskId: number, cause: string, detail: string | null = null) => ({
  taskId,
  title: `計画${taskId}`,
  cause,
  detail,
  since: ago(60).toISOString(),
});

describe('実行状況の回答の承認待ち', () => {
  test('理由と、却下理由の文を出す（節は枠・CI 待ちの後）', async () => {
    const { answer, section } = await ask({
      awaitingApproval: [
        wait(1664, 'plan_growth_hold'),
        wait(1665, 'plan_forbidden_change_hold'),
        wait(1666, 'manual_plan_rejected', 'あ'.repeat(200)),
        wait(1667, 'manual_approval'),
      ],
    });

    expect(answer.sections.map((s) => s.key)).toEqual([
      'slots',
      'awaitingCi',
      'awaitingApproval',
      'unreadNotices',
      'dailyReport',
    ]);
    // ago(60) = 2026-11-29T02:00Z = 11:00 JST.
    expect(section?.lines).toEqual([
      '承認待ち: #1664 計画1664 — 計画の作り直しが上限（11-29 11:00 から）',
      '承認待ち: #1665 計画1665 — 人の確認が必要な変更（11-29 11:00 から）',
      `承認待ち: #1666 計画1666 — 却下され改訂待ち: ${'あ'.repeat(120)}（11-29 11:00 から）`,
      '承認待ち: #1667 計画1667 — 手動の承認待ち（11-29 11:00 から）',
    ]);
  });

  test('稼働中テーマの枠の持ち主（先頭と同伴）は出さない', async () => {
    const { section } = await ask({
      awaitingApproval: [
        wait(1600, 'manual_approval'),
        wait(1601, 'manual_approval'),
        wait(1602, 'manual_approval'),
      ],
    });
    expect(section?.lines).toHaveLength(1);
    expect(section?.lines[0]).toContain('#1602');
  });

  test('0件は「ありません」', async () => {
    const { section } = await ask({});
    expect(section?.lines).toEqual(['承認待ちのタスクはありません']);
    expect(section?.failed).toBeUndefined();
  });

  test('取得に失敗したら failed で、ほかの節は残る', async () => {
    const { answer, section } = await ask({ failAwaitingApproval: true });
    expect(section).toEqual({
      key: 'awaitingApproval',
      lines: ['取得に失敗しました'],
      failed: true,
    });
    expect(text(answer)).toContain('CI 待ち: #1590');
  });
});
