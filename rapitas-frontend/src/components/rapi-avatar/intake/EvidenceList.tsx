/**
 * EvidenceList
 *
 * Shows the past knowledge behind a ラピ decision (task 1606): each item's ref,
 * date and relevance, a stale mark and conflict notes; `根拠なし` when nothing
 * qualified, and a distinct message when the read failed.
 * NOT responsible for fetching evidence.
 */
'use client';

import { useTranslations } from 'next-intl';
import type { EvidenceView } from './task-draft-types';

/**
 * Evidence list for a draft, an answer or a supervision row.
 *
 * @param props.evidence - Evidence from the API; nothing renders when absent. / 根拠
 */
export function EvidenceList({ evidence }: { evidence: EvidenceView | undefined }) {
  const t = useTranslations('rapiSupervisor.evidence');
  if (!evidence) return null;
  return (
    <div className="space-y-1">
      <h4 className="text-[11px] font-semibold text-zinc-600 dark:text-zinc-300">{t('title')}</h4>
      {evidence.needsHuman && (
        <p className="text-[11px] text-amber-700 dark:text-amber-400">{t('needsHuman')}</p>
      )}
      {evidence.status === 'unavailable' && (
        <p className="text-[11px] text-red-600 dark:text-red-400">{t('unavailable')}</p>
      )}
      {evidence.status === 'none' && (
        <p className="text-[11px] text-zinc-500 dark:text-zinc-400">{t('none')}</p>
      )}
      {evidence.status === 'ok' && (
        <ul className="space-y-0.5">
          {evidence.items.map((item) => (
            <li
              key={item.ref}
              className="flex flex-wrap items-baseline gap-x-1.5 text-[11px] text-zinc-700 dark:text-zinc-200"
            >
              <span className="font-mono font-semibold">{item.ref}</span>
              <span className="text-zinc-500 dark:text-zinc-400">{item.date}</span>
              <span className="text-zinc-500 dark:text-zinc-400">
                {t('relevance', { value: item.relevance.toFixed(2) })}
              </span>
              <span className="truncate">{item.title}</span>
              {item.stale && (
                <span className="text-amber-700 dark:text-amber-400">{t('stale')}</span>
              )}
              {item.note && <span className="text-amber-700 dark:text-amber-400">{item.note}</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
