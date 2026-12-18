/**
 * no-change-shortcut/completion
 *
 * What the publication paths ask about the shortcut (task 2023): whether the
 * verifier left a change behind, and whether a finished publication confirms
 * "no change needed" whatever the PR setting. Not responsible for publishing or
 * completing.
 */
import { prisma } from '../../../config';
import { isWorktreeUnchanged } from './eligibility';
import { readShortcutState } from './state';

/**
 * Before publishing: a verifier that changed files did not confirm "no change".
 * The changes stay in the worktree for the planner.
 *
 * @param taskId - Task / タスクID
 * @returns True when the shortcut was withdrawn and nothing must be published / 取り下げたら true
 */
export async function withdrawIfWorktreeChanged(taskId: number): Promise<boolean> {
  if (!(await readShortcutState(prisma, taskId))) return false;
  if (await isWorktreeUnchanged(taskId)) return false;
  const { withdrawShortcut } = await import('./withdraw');
  return withdrawShortcut(taskId, 'diff_changed');
}

/**
 * @param taskId - Task / タスクID
 * @param publication - Publication state / 公開の状態
 * @param filesChanged - Files the commit step changed / コミットした件数
 * @returns True when the completion is a confirmed "no change needed" / 修正不要の確認なら true
 */
export async function shortcutConfirmsNoChange(
  taskId: number,
  publication: string,
  filesChanged: number | undefined,
): Promise<boolean> {
  if (publication !== 'normal' || filesChanged) return false;
  return (await readShortcutState(prisma, taskId)) !== null;
}
