'use client';
/**
 * RapiLearnedCard
 *
 * "What ラピ learned": each preference she picked up, with the user's say on it —
 * that's right, fix it, or remove it. Only confirmed texts reach her prompt.
 * The requests live in use-rapi-learned.
 */
import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { Loader2 } from 'lucide-react';
import Pagination from '@/components/ui/pagination/Pagination';
import { useRapiLearned, type LearnedPreference } from './use-rapi-learned';

/** Mirrors MAX_CONTENT_CHARS in the backend's preference-store. */
const MAX_LENGTH = 200;

const SECONDARY =
  'rounded-lg border border-zinc-200 px-2.5 py-1 text-xs text-zinc-700 hover:bg-zinc-100 disabled:cursor-not-allowed disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-800';
const PRIMARY =
  'rounded-lg bg-indigo-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-50';

/** The row being edited, with the text as it was when the editor opened. */
type Editing = { id: number; expectedContent: string; draft: string } | null;

export default function RapiLearnedCard() {
  const t = useTranslations('rapiLearned');
  const { items, loadFailed, busy, notice, confirm, correct, remove } = useRapiLearned();
  const [editing, setEditing] = useState<Editing>(null);
  const [page, setPage] = useState(1);
  const [perPage, setPerPage] = useState(5);

  const totalPages = Math.max(1, Math.ceil((items?.length ?? 0) / perPage));
  // Removing the last item of the last page must not leave an empty page.
  const current = Math.min(page, totalPages);

  const save = async () => {
    if (!editing) return;
    const outcome = await correct(editing.id, editing.expectedContent, editing.draft);
    // A refused or failed save keeps the editor, so the draft is not lost.
    if (outcome === 'ok' || outcome === 'changed') setEditing(null);
  };

  const renderRow = (p: LearnedPreference) => (
    <li key={p.id} className="rounded-lg border border-zinc-200 p-3 dark:border-zinc-700">
      <span
        className={`mb-1 inline-block rounded px-1.5 py-0.5 text-[11px] ${
          p.status === 'confirmed'
            ? 'bg-green-100 text-green-700 dark:bg-green-900/40 dark:text-green-300'
            : 'bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-400'
        }`}
      >
        {t(p.status)}
      </span>
      {editing?.id === p.id ? (
        <>
          <textarea
            aria-label={t('editLabel')}
            value={editing.draft}
            maxLength={MAX_LENGTH}
            rows={3}
            onChange={(e) => setEditing({ ...editing, draft: e.target.value })}
            className="w-full resize-y rounded-lg border border-zinc-200 bg-white p-2 text-sm text-zinc-800 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-100"
          />
          <div className="mt-2 flex gap-2">
            <button
              type="button"
              className={PRIMARY}
              disabled={busy || !editing.draft.trim()}
              onClick={() => void save()}
            >
              {t('save')}
            </button>
            <button type="button" className={SECONDARY} onClick={() => setEditing(null)}>
              {t('cancel')}
            </button>
          </div>
        </>
      ) : (
        <>
          <p className="break-words text-sm text-zinc-800 dark:text-zinc-100">{p.content}</p>
          <div className="mt-2 flex flex-wrap gap-2">
            {p.status === 'pending' && (
              <button
                type="button"
                className={PRIMARY}
                disabled={busy}
                onClick={() => void confirm(p.id, p.content)}
              >
                {t('confirm')}
              </button>
            )}
            <button
              type="button"
              className={SECONDARY}
              disabled={busy}
              onClick={() => setEditing({ id: p.id, expectedContent: p.content, draft: p.content })}
            >
              {t('edit')}
            </button>
            <button
              type="button"
              className={SECONDARY}
              disabled={busy}
              onClick={() => void remove(p.id)}
            >
              {t('remove')}
            </button>
          </div>
        </>
      )}
    </li>
  );

  return (
    <div
      id="rapi-learned"
      className="rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-700 dark:bg-zinc-900"
    >
      <h2 className="mb-1 text-base font-semibold text-zinc-900 dark:text-zinc-100">
        {t('title')}
      </h2>
      <p className="mb-3 text-xs text-zinc-500 dark:text-zinc-400">{t('description')}</p>

      {notice && (
        <p role="alert" className="mb-2 text-xs text-red-600 dark:text-red-400">
          {t(notice)}
        </p>
      )}

      {loadFailed ? (
        <p className="text-xs text-red-600 dark:text-red-400">{t('loadFailed')}</p>
      ) : items === null ? (
        <Loader2 className="h-4 w-4 animate-spin text-zinc-400" />
      ) : items.length === 0 ? (
        <p className="text-xs text-zinc-500 dark:text-zinc-400">{t('empty')}</p>
      ) : (
        <>
          <ul className="space-y-2">
            {items.slice((current - 1) * perPage, current * perPage).map(renderRow)}
          </ul>
          <Pagination
            currentPage={current}
            totalPages={totalPages}
            itemsPerPage={perPage}
            onPageChange={setPage}
            onItemsPerPageChange={setPerPage}
            spacingClassName="mt-3"
          />
        </>
      )}
    </div>
  );
}
