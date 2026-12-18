/**
 * idle-theme-resume
 *
 * The one conditional write that moves an idle theme back to running. Deciding
 * whether to resume (and announcing it) belongs to auto-run-idle-themes.
 */
import type { PrismaClient } from '../../../generated/prisma-postgres';
import { withRestartGate } from '../../scheduling/auto-restart-merged-code/restart-gate';
import type { ThemeAutoRunState } from './theme-auto-run-service';

/**
 * Start an idle theme only while its row still matches what the caller observed.
 * Every caller decides across awaits, so an unconditional start (startAutoRun)
 * would override a user stop or pause made in the meantime.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param state - The idle row the decision was based on / 判定の根拠にしたアイドル行
 * @param now - Start time to record / 記録する開始時刻
 * @returns true when the theme was resumed. / 再開した場合は true
 */
export async function resumeIdleThemeIfUnchanged(
  prisma: PrismaClient,
  state: ThemeAutoRunState,
  now: Date,
): Promise<boolean> {
  // NOTE: the gate is shared with finalizeStop, whose two writes leave a row that
  // still matches a timer stop in between.
  const { count } = await withRestartGate(() =>
    prisma.themeAutoRun.updateMany({
      where: {
        themeId: state.themeId,
        status: 'idle',
        enabled: state.enabled,
        // A finalized stop differs from a timer stop only here; `?? null` because
        // Prisma drops an undefined condition.
        idleStoppedAt: state.idleStoppedAt ?? null,
      } as unknown as Parameters<typeof prisma.themeAutoRun.updateMany>[0]['where'],
      data: {
        enabled: true,
        status: 'running',
        startedAt: now,
        lastError: null,
        idleSince: null,
        idleStoppedAt: null,
      } as unknown as Parameters<typeof prisma.themeAutoRun.updateMany>[0]['data'],
    }),
  );
  return count > 0;
}
