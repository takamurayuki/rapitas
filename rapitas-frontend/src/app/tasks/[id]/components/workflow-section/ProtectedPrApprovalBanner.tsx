'use client';
/**
 * ProtectedPrApprovalBanner
 *
 * Shows, on the task page, a protected-path PR of this task that waits for a
 * person's approval, with the same approve button as ラピ's decision inbox.
 * Before this the button appeared only in ラピ's watch card, so a task whose
 * workflow tabs were all done looked finished while its PR waited. Deciding
 * what needs approval stays on the server (`GET /supervision/decisions`).
 */
import { useCallback, useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { API_BASE_URL } from '@/utils/api';
import {
  ProtectedPrApproval,
  type DecisionItem,
} from '@/components/rapi-avatar/intake/DecisionInbox';

/**
 * The approval banner for one task; renders nothing when no PR of it waits.
 *
 * @param props.taskId - Task shown on the page / 表示中のタスク
 */
export default function ProtectedPrApprovalBanner({ taskId }: { taskId: number }) {
  const t = useTranslations('rapiAvatar.watch.decisions');
  const ta = useTranslations('rapiDecisionApproval');
  const [items, setItems] = useState<DecisionItem[]>([]);
  const [headChanged, setHeadChanged] = useState(false);

  const look = useCallback(async () => {
    try {
      const res = await fetch(`${API_BASE_URL}/supervision/decisions`);
      if (!res.ok) return;
      const body = (await res.json()) as { items?: DecisionItem[] };
      setItems(
        (body.items ?? []).filter((i) => i.taskId === taskId && i.kind === 'protectedPathPr'),
      );
    } catch {
      // Non-fatal: ラピ's watch card still offers the same approval.
    }
  }, [taskId]);

  useEffect(() => {
    void look();
  }, [look]);

  if (items.length === 0 && !headChanged) return null;
  return (
    <div className="mx-4 mt-3 space-y-1 rounded-lg border border-amber-300 bg-amber-50 p-3 dark:border-amber-700 dark:bg-amber-900/20">
      <p className="text-xs font-semibold text-amber-800 dark:text-amber-300">
        {t('kind.protectedPathPr')}
      </p>
      {headChanged && (
        <p role="alert" className="text-[11px] text-red-600 dark:text-red-400">
          {ta('error.head_changed')}
        </p>
      )}
      {items.map((item) =>
        item.pr ? (
          <div key={`${item.pr.number}:${item.pr.headSha}`} className="space-y-1">
            <p className="text-[11px] text-zinc-700 dark:text-zinc-200">{item.summary}</p>
            <ProtectedPrApproval
              taskId={item.taskId}
              pr={item.pr}
              onChanged={() => void look()}
              onHeadChanged={setHeadChanged}
            />
          </div>
        ) : null,
      )}
    </div>
  );
}
