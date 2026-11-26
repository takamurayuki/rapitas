/**
 * ci-repair-admit-safely
 *
 * Entry point the scheduler calls BEFORE any next-task selection (task 1554:
 * a red-CI repair takes precedence over the theme's next selection). Lazy so
 * the scheduler graph does not load the admission module statically (tests
 * mock it), and failures never stop the tick. Calling it twice in one tick is
 * safe: admission is idempotent (reservations are CAS no-ops when present,
 * logs and notifications fire once per repair item / preemption).
 */
import type { PrismaClient } from '../../../../generated/prisma-postgres';
import { createLogger } from '../../../../config/logger';

const log = createLogger('theme-auto-run-scheduler');

/**
 * Admit the theme's red-CI repairs, swallowing any error.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param themeId - Theme / テーマID
 */
export async function admitCiRepairsSafely(prisma: PrismaClient, themeId: number): Promise<void> {
  try {
    const { admitCiRepairs } = await import('./ci-repair-admission');
    await admitCiRepairs(prisma, themeId);
  } catch (err) {
    log.warn({ err, themeId }, '[ThemeAutoRunScheduler] CI repair admission failed');
  }
}
