/**
 * delegated-answer-theme-gate
 *
 * Whether a theme's auto-run holds ラピ's delegated answers (task 1746, D5),
 * and the re-check made inside the transaction that confirms such an answer.
 * A person's answer is never held here; only the delegation path asks.
 */
import { ConflictError } from '../../middleware/error-handler';
import { PAUSED_AUTO_RUN_STATUSES } from './auto-run/theme-auto-run-types';

/** The auto-run row fields the rule reads. */
export interface ThemeRunState {
  enabled: boolean;
  status: string;
}

/** The transaction slice the confirmation re-check reads. */
export interface ThemeGateTx {
  task: {
    findUnique(args: {
      where: { id: number };
      select: { themeId: true };
    }): Promise<{ themeId: number | null } | null>;
  };
  themeAutoRun: {
    findFirst(args: {
      where: { themeId: number };
      select: { enabled: true; status: true };
    }): Promise<ThemeRunState | null>;
  };
}

/**
 * Whether the theme's auto-run state holds delegated answers.
 *
 * @param run - The theme's auto-run row, null when it has none / 自動実行の行（無ければ null）
 * @returns True when disabled, stopping or paused in any way / 停止中なら true
 */
export function isThemeHeldForDelegation(run: ThemeRunState | null): boolean {
  if (!run) return false;
  return (
    !run.enabled ||
    run.status === 'stopping' ||
    PAUSED_AUTO_RUN_STATUSES.some((status) => status === run.status)
  );
}

/**
 * Re-read the task's theme inside the confirming transaction and refuse a held one.
 * A failed read throws as is, so the transaction rolls back and nothing is confirmed.
 *
 * @param tx - The confirming transaction / 回答を確定するトランザクション
 * @param taskId - Task being answered / 対象タスク
 * @throws {ConflictError} `theme_paused` when the theme holds delegated answers / テーマが停止中のとき
 */
export async function assertThemeRunningInTx(tx: ThemeGateTx, taskId: number): Promise<void> {
  const task = await tx.task.findUnique({ where: { id: taskId }, select: { themeId: true } });
  if (task?.themeId == null) return;
  const run = await tx.themeAutoRun.findFirst({
    where: { themeId: task.themeId },
    select: { enabled: true, status: true },
  });
  if (isThemeHeldForDelegation(run)) {
    throw new ConflictError('テーマが停止中のため委任回答を確定しません', 'theme_paused');
  }
}
