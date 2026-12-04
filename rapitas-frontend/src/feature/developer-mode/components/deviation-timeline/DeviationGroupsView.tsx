'use client';

/**
 * DeviationGroupsView
 *
 * Shows the deviations as three plainly-titled groups instead of one mixed,
 * chronological list of raw commands (2026-11-29): files changed outside the
 * plan, planned files left unchanged, and out-of-plan commands / HTTP calls.
 * Rows that carry a log line open it. Not responsible for fetching or auditing.
 */

import { useState, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import Pagination from '@/components/ui/pagination/Pagination';
import { commandSummary, groupDeviations } from './deviation-groups';
import type { DeviationEntry } from './deviation-timeline.types';

/** Paginate a group once it grows past this many rows. */
const PAGINATE_THRESHOLD = 10;

const TONE = {
  red: 'border-red-200 bg-red-50/60 text-red-900 dark:border-red-500/30 dark:bg-red-950/30 dark:text-red-100',
  amber:
    'border-amber-200 bg-amber-50/60 text-amber-900 dark:border-amber-500/30 dark:bg-amber-950/30 dark:text-amber-100',
} as const;

/** A titled group whose rows paginate past the threshold. */
function Group<T>({
  title,
  hint,
  items,
  renderRow,
  footer,
}: {
  title: string;
  hint: string;
  items: T[];
  renderRow: (item: T, index: number) => ReactNode;
  footer?: ReactNode;
}) {
  const [currentPage, setCurrentPage] = useState(1);
  const [itemsPerPage, setItemsPerPage] = useState(PAGINATE_THRESHOLD);
  if (items.length === 0) return null;
  const paged = items.length > PAGINATE_THRESHOLD;
  const visible = paged
    ? items.slice((currentPage - 1) * itemsPerPage, currentPage * itemsPerPage)
    : items;
  return (
    <section className="space-y-1">
      {title && (
        <h4 className="text-xs font-semibold text-zinc-800 dark:text-zinc-100">
          {title} <span className="font-normal text-zinc-500">({items.length})</span>
        </h4>
      )}
      <p className="text-[11px] text-zinc-500 dark:text-zinc-400">{hint}</p>
      <div className="space-y-1">{visible.map(renderRow)}</div>
      {paged && (
        <Pagination
          currentPage={currentPage}
          totalPages={Math.max(1, Math.ceil(items.length / itemsPerPage))}
          itemsPerPage={itemsPerPage}
          onPageChange={setCurrentPage}
          onItemsPerPageChange={(n) => {
            setItemsPerPage(n);
            setCurrentPage(1);
          }}
        />
      )}
      {footer}
    </section>
  );
}

/** A row that opens its log when it has one. */
function Row({
  entry,
  tone,
  onSelect,
  title,
  children,
}: {
  entry: DeviationEntry;
  tone: keyof typeof TONE;
  onSelect?: (entry: DeviationEntry) => void;
  title?: string;
  children: ReactNode;
}) {
  const t = useTranslations('deviationTimeline');
  const className = `flex w-full items-baseline gap-2 rounded-md border px-2 py-1 text-left text-xs ${TONE[tone]}`;
  if (onSelect && entry.logSequence !== undefined) {
    return (
      <button
        type="button"
        data-testid="deviation-item"
        data-category={entry.category}
        className={`${className} hover:brightness-95 dark:hover:brightness-125`}
        title={title ?? t('clickHint')}
        onClick={() => onSelect(entry)}
      >
        {children}
      </button>
    );
  }
  return (
    <div
      data-testid="deviation-item"
      data-category={entry.category}
      className={className}
      title={title}
    >
      {children}
    </div>
  );
}

/**
 * @param entries - Timeline entries, chronological / 時系列のエントリ
 * @param onSelect - Opens the log around an entry / ログの前後を開く
 */
export function DeviationGroupsView({
  entries,
  onSelect,
}: {
  entries: DeviationEntry[];
  onSelect?: (entry: DeviationEntry) => void;
}) {
  const t = useTranslations('deviationTimeline');
  const { outFiles, missing, outOps } = groupDeviations(entries);
  const time = (e: DeviationEntry) =>
    e.occurredAt ? new Date(e.occurredAt).toLocaleTimeString() : null;

  return (
    <div className="space-y-3">
      <Group
        title={t('groups.outFiles.title')}
        hint={t('groups.outFiles.hint')}
        items={outFiles}
        renderRow={(file) => (
          <Row key={file.path} entry={file.entries[0]} tone="red" onSelect={onSelect}>
            <span className="font-semibold">{file.name}</span>
            <span className="min-w-0 flex-1 truncate text-[11px] opacity-70" title={file.path}>
              {file.dir}
            </span>
            {file.entries.length > 1 && (
              <span className="shrink-0 opacity-70">
                {t('editCount', { n: file.entries.length })}
              </span>
            )}
          </Row>
        )}
      />
      <Group
        title={t('groups.missing.title')}
        hint={t('groups.missing.hint')}
        items={missing}
        renderRow={(m, i) => (
          <Row key={`${m.path}-${i}`} entry={m.entry} tone="amber" onSelect={onSelect}>
            <span className="min-w-0 flex-1 break-all font-mono">{m.path}</span>
          </Row>
        )}
        footer={
          <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
            {t('groups.missing.scriptNote')}
          </p>
        }
      />
      {outOps.length > 0 && (
        <details className="group/ops">
          <summary className="cursor-pointer text-xs font-semibold text-zinc-800 dark:text-zinc-100">
            {t('groups.outOps.title')}{' '}
            <span className="font-normal text-zinc-500">({outOps.length})</span>
          </summary>
          <div className="mt-1">
            <Group
              title=""
              hint={t('groups.outOps.hint')}
              items={outOps}
              renderRow={(op, i) => (
                <Row
                  key={`${op.seq ?? 'op'}-${i}`}
                  entry={op}
                  tone="red"
                  onSelect={onSelect}
                  title={op.display}
                >
                  <span className="shrink-0 opacity-75">{t(`kind.${op.kind}`)}</span>
                  <span className="min-w-0 flex-1 truncate font-mono">
                    {commandSummary(op.display)}
                  </span>
                  {time(op) && <span className="shrink-0 tabular-nums opacity-60">{time(op)}</span>}
                </Row>
              )}
            />
          </div>
        </details>
      )}
    </div>
  );
}
