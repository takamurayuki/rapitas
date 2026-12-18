/**
 * no-change-shortcut/repair-or-withdraw
 *
 * The repair bounce as the verify failure paths call it (task 2023): inside the
 * shortcut there is no implementer to bounce to, so the shortcut is withdrawn
 * instead and neither a repair row nor repair budget is spent. Not responsible
 * for judging or for the bounce itself (verify-self-repair.ts).
 */
import { prisma } from '../../../config';
import type { VerifyRepairResult } from '../verify-repair-result-types';
import type { attemptVerifyRepair } from '../verify-self-repair';
import { readShortcutState } from './state';

/** `stale` tells every caller to neither bounce nor block. */
export type RepairOrWithdrawResult = VerifyRepairResult & { shortcutWithdrawn?: boolean };

/**
 * Same arguments and result as `attemptVerifyRepair`.
 *
 * @returns The bounce result, or a `stale` result when the shortcut was taken back / 差し戻し結果
 * @throws Propagates a failed marker read or write: bouncing blind would count a repair. / 読み書き失敗は伝播
 */
export async function attemptVerifyRepairOrWithdraw(
  ...args: Parameters<typeof attemptVerifyRepair>
): Promise<RepairOrWithdrawResult> {
  const [taskId, currentStatus] = args;
  if (currentStatus !== 'completed' && (await readShortcutState(prisma, taskId))) {
    const { withdrawShortcut } = await import('./withdraw');
    const shortcutWithdrawn = await withdrawShortcut(taskId, 'verify_repair');
    return { bounced: false, stale: true, shortcutWithdrawn };
  }
  const repair = await import('../verify-self-repair');
  return repair.attemptVerifyRepair(...args);
}
