'use client';
/**
 * NoteOrganizeBar
 *
 * 「フォルダに整理」 on the /notes page (nav78 §3.7): the button, the result of
 * the run just made (「N件を移動し、フォルダをM件作りました」, every moved note
 * with its folder, and 「残りは次回の整理で扱います」 when something was
 * skipped, failed or carried over), and otherwise the latest run. A run the
 * server stopped (status `failed`, §3.5) is shown as a failure, with what it
 * wrote before stopping; it says writes kept failing only when errorSummary
 * says that was the cause.
 *
 * Not responsible for calling the server — see useNoteOrganize.
 */
import { useTranslations } from 'next-intl';
import { FolderInput, X } from 'lucide-react';
import { hasLeftovers, stoppedByWriteFailures } from './note-organize-api';
import type { NoteOrganizeState } from './useNoteOrganize';

/** The date of a run as the page shows it (local date and time). */
function formatRunDate(iso: string): string {
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

interface Props {
  organize: NoteOrganizeState;
}

/**
 * The organizer's button, result and latest-run line.
 *
 * @param props.organize - State from useNoteOrganize / 整理の状態
 */
export default function NoteOrganizeBar({ organize }: Props) {
  const t = useTranslations('notes.organize');
  const { running, result, lastRun, failure } = organize;
  const aborted = result?.status === 'failed';

  const lastLine = (() => {
    if (!lastRun) return null;
    const date = formatRunDate(lastRun.startedAt);
    if (lastRun.status === 'running') return t('lastRunRunning', { date });
    if (lastRun.status === 'failed') {
      // A run aborted after writing some moves keeps them (§3.5); say how many.
      const wrote = lastRun.movedCount > 0 || lastRun.createdFolders > 0;
      const line = wrote
        ? t('lastRunFailedCounts', {
            date,
            moved: lastRun.movedCount,
            created: lastRun.createdFolders,
          })
        : t('lastRunFailed', { date });
      return hasLeftovers(lastRun) ? `${line} ${t('leftover')}` : line;
    }
    const line = t('lastRun', {
      date,
      moved: lastRun.movedCount,
      created: lastRun.createdFolders,
    });
    return hasLeftovers(lastRun) ? `${line} ${t('leftover')}` : line;
  })();

  return (
    <section
      aria-label={t('regionLabel')}
      className="px-5 py-2 border-b border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-900 text-xs text-zinc-600 dark:text-zinc-300"
    >
      <div className="flex items-center justify-between gap-3">
        <p className="truncate" data-testid="note-organize-last">
          {result ? null : lastLine}
        </p>
        <button
          type="button"
          onClick={() => void organize.organize()}
          disabled={running}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-600 bg-white dark:bg-zinc-800 text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-700 disabled:opacity-60 shrink-0"
        >
          <FolderInput className="w-3.5 h-3.5 text-indigo-500" />
          {running ? t('running') : t('button')}
        </button>
      </div>

      {failure && (
        <p role="alert" className="mt-2 text-red-600 dark:text-red-400">
          {failure === 'busy' ? t('busy') : t('failed')}
        </p>
      )}

      {result && (
        <div className="mt-2 rounded-lg border border-indigo-100 dark:border-indigo-900 bg-white dark:bg-zinc-800 p-3">
          <div className="flex items-start justify-between gap-2">
            {aborted ? (
              <div role="alert" className="text-red-600 dark:text-red-400">
                {/* NOTE: "writes kept failing" only when the server says so (review
                    stage2 re-review C1); an unexpected error also ends as failed. */}
                <p className="font-medium">
                  {stoppedByWriteFailures(result.errorSummary) ? t('aborted') : t('abortedOther')}
                </p>
                <p>
                  {t('abortedResult', {
                    moved: result.moved.length,
                    created: result.createdFolders.length,
                  })}
                </p>
              </div>
            ) : (
              <p className="font-medium text-zinc-800 dark:text-zinc-100" role="status">
                {t('result', { moved: result.moved.length, created: result.createdFolders.length })}
              </p>
            )}
            <button
              type="button"
              onClick={organize.dismiss}
              aria-label={t('close')}
              className="p-0.5 text-zinc-400 hover:text-zinc-600 dark:hover:text-zinc-200"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
          {result.moved.length > 0 && (
            // NOTE: every move is listed (review stage2-C must-fix 2). A run writes
            // at most MOVE_CAP (100) moves, so the scrolling list stays bounded;
            // cutting it at 50 hid where the rest went.
            <ul className="mt-2 max-h-48 overflow-y-auto space-y-0.5" aria-label={t('movedList')}>
              {result.moved.map((m) => (
                <li key={m.noteId} className="truncate">
                  {t('movedItem', { title: m.title || t('untitled'), folder: m.folderName })}
                </li>
              ))}
            </ul>
          )}
          {hasLeftovers(result) && (
            <p className="mt-2 text-amber-700 dark:text-amber-400">{t('leftover')}</p>
          )}
        </div>
      )}
    </section>
  );
}
