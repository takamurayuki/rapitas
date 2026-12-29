'use client';
/**
 * DelegationSkipReasons
 *
 * Full-width card listing why ラピ left questions unanswered in the last 7
 * days. Its load failure stays inside the card and does not affect the rest of
 * the supervision page.
 */

import { useTranslations } from 'next-intl';
import { useDelegationSkipReasons } from '../_hooks/useDelegationSkipReasons';

const HEAD_CELL =
  'px-2 py-2 font-semibold text-zinc-500 dark:text-zinc-400 border-b border-zinc-300 dark:border-zinc-700';
const BODY_CELL = 'px-2 py-2.5 align-top border-b border-zinc-100 dark:border-zinc-800';

/** Rows ordered by count (largest first), ties by code. */
function sortRows(counts: Record<string, number>): [string, number][] {
  return Object.entries(counts).sort(([a, x], [b, y]) => y - x || (a < b ? -1 : 1));
}

/** Table of skip reasons with their Japanese/English descriptions. */
function ReasonTable({ rows }: { rows: [string, number][] }) {
  const t = useTranslations('agents.supervision.skipReasons');
  return (
    <table className="w-full border-collapse text-sm">
      <caption className="sr-only">{t('caption')}</caption>
      <thead>
        <tr>
          <th scope="col" className={`${HEAD_CELL} text-left`}>
            {t('reasonColumn')}
          </th>
          <th scope="col" className={`${HEAD_CELL} w-24 text-right`}>
            {t('countColumn')}
          </th>
        </tr>
      </thead>
      <tbody>
        {rows.map(([code, count]) => {
          const known = t.has(`codes.${code}`);
          const description = known ? t(`codes.${code}`) : null;
          const english = known ? t(`english.${code}`) : null;
          return (
            <tr key={code}>
              <td className={`${BODY_CELL} text-zinc-800 dark:text-zinc-200`}>
                {description && <span>{description} </span>}
                <code className="rounded bg-zinc-100 dark:bg-zinc-800 px-1.5 py-px text-xs">
                  {code}
                </code>
                {/* The English UI would otherwise repeat the same sentence twice. */}
                {english && english !== description && (
                  <span className="block text-zinc-500 dark:text-zinc-400">{english}</span>
                )}
              </td>
              <td
                className={`${BODY_CELL} text-right font-semibold tabular-nums text-zinc-900 dark:text-zinc-100`}
              >
                {count}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

/** Skip-reason card: placeholder, failure, empty message or table. */
export function DelegationSkipReasons() {
  const t = useTranslations('agents.supervision.skipReasons');
  const { skippedByReason, loading, error } = useDelegationSkipReasons();
  const rows = skippedByReason ? sortRows(skippedByReason) : [];

  let content;
  if (loading) {
    content = (
      <div
        data-testid="delegation-skip-loading"
        className="animate-pulse h-16 rounded-lg bg-zinc-200 dark:bg-zinc-700"
      />
    );
  } else if (error) {
    content = (
      <p role="alert" className="text-sm font-medium text-rose-800 dark:text-rose-300">
        {t('loadFailed')}
      </p>
    );
  } else if (rows.length === 0) {
    content = <p className="text-sm text-zinc-500 dark:text-zinc-400">{t('empty')}</p>;
  } else {
    content = <ReasonTable rows={rows} />;
  }

  return (
    <section
      data-testid="delegation-skip-reasons"
      className="rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 p-5"
    >
      <h2 className="text-base font-semibold text-zinc-900 dark:text-zinc-100 mb-3">
        {t('title')}
      </h2>
      {content}
    </section>
  );
}
