/** 直行時のテーマ状態を照会し、枠の要否を判定する。 */
import { prisma } from '../../config';
import { createLogger } from '../../config/logger';

const log = createLogger('workflow-direct-slot');

/**
 * 稼働中・idle・未設定は open、一時停止は gated、読取失敗は unreadable。
 * unreadable は空き枠の有無にかかわらず直接実行を見送る。
 */
export async function themeGate(taskId: number): Promise<'open' | 'gated' | 'unreadable'> {
  try {
    const task = await prisma.task.findUnique({ where: { id: taskId }, select: { themeId: true } });
    if (task?.themeId == null) return 'open';
    const run = await prisma.themeAutoRun.findFirst({
      where: { themeId: task.themeId },
      select: { status: true },
    });
    const status = run?.status ?? '';
    return status.startsWith('paused') || status === 'stopping' ? 'gated' : 'open';
  } catch (err) {
    log.warn({ taskId, err }, '[DirectSlot] テーマ状態を読めないため直接実行を待機');
    return 'unreadable';
  }
}
