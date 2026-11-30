/**
 * recover-on-startup
 *
 * Decides, after a backend restart, whether the theme auto-run scheduler must
 * start ticking again. Moved out of theme-auto-run-scheduler.ts (file-size
 * limit, task 1673). Not responsible for the tick itself.
 */
import { prisma } from '../../../../config';
import { createLogger } from '../../../../config/logger';
import { findByStatuses, PAUSED_AUTO_RUN_STATUSES } from '../theme-auto-run-service';

const log = createLogger('theme-auto-run-scheduler');

/**
 * Recover on server restart:
 *  - Any ThemeAutoRun still in 'running'/'paused' OR idle-but-ARMED
 *    (enabled:true) should resume — start the scheduler so its tick drives them.
 *  - 'stopping' records retry normal stop settlement before becoming idle.
 *
 * CRITICAL for the perpetual loop: an `all_done` theme parks at status:'idle'
 * with enabled:true (armed) waiting for processIdleThemes to auto-resume it when
 * work reappears. But processIdleThemes only runs while the scheduler is
 * TICKING. If recovery resumed only 'running'/'paused', ANY restart while a
 * theme was idle (including the self-deploy restart, which fires precisely at
 * the 0-agent all_done quiet point) would leave the scheduler stopped and the
 * loop permanently dead. Resuming on enabled:true closes that self-defeating gap.
 *
 * A TIMER-stopped theme (enabled:false WITH idleStoppedAt) needs the ticker
 * too, for the two things design points 5 and 6 promise it: the nightly
 * self-refill still runs in place, and a human-filed task re-arms it. Both
 * live in processIdleThemes, so a restart while timer-stopped silently ended
 * them — observed 2026-09-27: the 06:00 self-healing restart left theme 1
 * inert for 22 hours and the 03:00 refill never fired. A USER stop
 * (idleStoppedAt null) stays stopped: processStoppedIdleTheme returns
 * immediately for it, so ticking changes nothing.
 *
 * @param start - The scheduler's start(processQueue) / スケジューラの開始関数
 */
export async function recoverThemeAutoRunsOnStartup(
  start: (processQueue: boolean) => void,
): Promise<void> {
  // A restart does not prove task/session settlement succeeded. Retry the
  // durable stop targets through the normal stopping handler before finalizing.
  const pending = await findByStatuses(['stopping', 'running', ...PAUSED_AUTO_RUN_STATUSES]);
  const running = pending.filter((state) => state.status !== 'stopping');
  const armed = await prisma.themeAutoRun
    .count({ where: { enabled: true, status: 'idle' } })
    .catch(() => 0);
  const timerStopped = await prisma.themeAutoRun
    .count({ where: { enabled: false, status: 'idle', idleStoppedAt: { not: null } } })
    .catch(() => 0);
  if (pending.length > 0 || armed > 0 || timerStopped > 0) {
    log.info(
      `[ThemeAutoRunScheduler] Resuming after restart (running/paused=${running.length}, armed-idle=${armed}, timer-stopped=${timerStopped})`,
    );
    start(running.length > 0 || armed > 0);
  }
}
