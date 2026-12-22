'use client';
/**
 * GoalDeleteDialog
 *
 * Confirmation for deleting a whole goal. Lists what goes (the goal, its
 * milestones, its linked tasks) with counts first and puts the actions last,
 * so the person reads the consequence before the button. The counts come from
 * the server's own preview, the same count the delete uses.
 */
import { Trash2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Modal } from '@/components/ui/modal/Modal';
import type { GoalDeletionPreview } from '../../_hooks/goals-api';

interface GoalDeleteDialogProps {
  goalName: string;
  preview: GoalDeletionPreview;
  /** A failure or refusal to show, in the backend's words. */
  error?: string | null;
  /** Disables the buttons while the request is in flight. */
  submitting?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

/**
 * Renders the goal-deletion confirmation.
 *
 * @param goalName - The goal's name / ゴールの名前
 * @param preview - Counts of what will go / 消える件数
 * @param error - Error to show / 表示するエラー
 * @param submitting - Whether the delete is in flight / 送信中か
 * @param onCancel - Closes without deleting / 取りやめ
 * @param onConfirm - Deletes / 削除する
 */
export function GoalDeleteDialog({
  goalName,
  preview,
  error,
  submitting = false,
  onCancel,
  onConfirm,
}: GoalDeleteDialogProps) {
  const t = useTranslations('goals');
  const blocked = preview.protectedCount > 0;
  const rows = [
    { label: t('deleteGoal.rowGoal'), count: 1 },
    { label: t('deleteGoal.rowMilestones'), count: preview.milestones },
    { label: t('deleteGoal.rowTasks'), count: preview.tasks },
  ];

  return (
    <Modal
      open
      // Esc and backdrop must not close it mid-request: the delete would still finish and navigate.
      onClose={submitting ? () => {} : onCancel}
      icon={<Trash2 className="h-4 w-4 text-red-600 dark:text-red-400" />}
      title={t('deleteGoal.dialogTitle')}
      maxWidthClass="max-w-md"
      footer={
        <>
          <button
            type="button"
            onClick={onCancel}
            disabled={submitting}
            className="rounded-lg px-3 py-1.5 text-sm text-zinc-600 hover:bg-zinc-100 disabled:opacity-50 dark:text-zinc-300 dark:hover:bg-zinc-800"
          >
            {t('deleteGoal.cancel')}
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={submitting || blocked}
            className="rounded-lg bg-red-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-red-500 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {t('deleteGoal.submit')}
          </button>
        </>
      }
    >
      <p className="mb-4 text-sm text-zinc-600 dark:text-zinc-300">{goalName}</p>
      <p className="mb-1.5 text-xs font-semibold text-zinc-500 dark:text-zinc-400">
        {t('deleteGoal.willGo')}
      </p>
      <dl className="mb-4 divide-y divide-zinc-200 rounded-md border border-zinc-200 text-sm dark:divide-zinc-700 dark:border-zinc-700">
        {rows.map((row) => (
          <div key={row.label} className="flex justify-between px-3 py-2">
            <dt className="text-zinc-800 dark:text-zinc-100">{row.label}</dt>
            <dd className="font-semibold text-zinc-900 dark:text-zinc-50">
              {t('deleteGoal.count', { count: row.count })}
            </dd>
          </div>
        ))}
      </dl>
      <p className="mb-2 text-xs text-zinc-600 dark:text-zinc-300">{t('deleteGoal.noteTasks')}</p>
      <p className="text-xs text-zinc-600 dark:text-zinc-300">{t('deleteGoal.noteAtomic')}</p>
      {(blocked || error) && (
        <p role="alert" className="mt-3 text-sm text-red-600 dark:text-red-400">
          {error ?? t('deleteGoal.protected', { count: preview.protectedCount })}
        </p>
      )}
    </Modal>
  );
}
