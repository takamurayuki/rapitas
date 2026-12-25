'use client';
/**
 * ScreenMockResultDiff
 *
 * The code diff the result check shows instead of the image when a task changed no screen file
 * (#2311): loads it and draws it with added and removed lines in different colours.
 * Not responsible for the answer buttons (ScreenMockResultCheck).
 */

import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { API_BASE_URL } from '@/utils/api';

interface ResultDiff {
  files: string[];
  diff: string;
  truncatedLines: number;
}

/** Load state of the diff. */
export type ResultDiffState = { status: 'loading' | 'error' } | { status: 'ok'; data: ResultDiff };

/** What a diff line is, by its place in the diff. */
export type DiffLineKind = 'header' | 'hunk' | 'add' | 'del' | 'ctx';

/** Text and background of each line kind; the contrast test reads it. */
export const LINE_CLASS: Record<DiffLineKind, string> = {
  header: 'text-zinc-500 dark:text-zinc-400',
  hunk: 'bg-zinc-200 text-zinc-700 dark:bg-zinc-700 dark:text-zinc-200',
  add: 'bg-green-100 text-green-900 dark:bg-green-950 dark:text-green-200',
  del: 'bg-red-100 text-red-900 dark:bg-red-950 dark:text-red-200',
  ctx: 'text-zinc-700 dark:text-zinc-300',
};

/**
 * Tell what each line of a unified diff is.
 *
 * @param diff - Unified diff text / 差分の本文
 * @returns One entry per line; `---` and `+++` are headers only before the first hunk of a file
 *   / 行ごとの種類
 */
export function classifyDiffLines(diff: string): { kind: DiffLineKind; text: string }[] {
  if (diff === '') return [];
  let inHunk = false;
  return diff.split('\n').map((text) => {
    let kind: DiffLineKind = 'header';
    if (text.startsWith('diff --git ')) inHunk = false;
    else if (text.startsWith('@@')) {
      inHunk = true;
      kind = 'hunk';
    } else if (inHunk) {
      kind = text.startsWith('+') ? 'add' : text.startsWith('-') ? 'del' : 'ctx';
    }
    return { kind, text };
  });
}

function isResultDiff(v: unknown): v is ResultDiff {
  const o = v as Partial<ResultDiff> | null;
  return (
    !!o &&
    Array.isArray(o.files) &&
    o.files.every((f) => typeof f === 'string') &&
    typeof o.diff === 'string' &&
    Number.isInteger(o.truncatedLines) &&
    (o.truncatedLines as number) >= 0
  );
}

/**
 * Load the diff of a result question.
 *
 * @param url - Backend-relative diff path, or undefined when the view shows an image / 差分のパス
 * @returns The load state; `loading` when there is no url / 読み込みの状態
 */
export function useScreenResultDiff(url: string | undefined): ResultDiffState {
  const [entry, setEntry] = useState<{ url?: string; state: ResultDiffState }>({
    url,
    state: { status: 'loading' },
  });
  // NOTE: Dropped as soon as the url changes, so coming back to an earlier url never reuses its old
  // result while (or after) the new request runs.
  if (entry.url !== url) setEntry({ url, state: { status: 'loading' } });
  useEffect(() => {
    if (!url) return;
    const abort = new AbortController();
    const finish = (state: ResultDiffState) => {
      if (!abort.signal.aborted) setEntry({ url, state });
    };
    void (async () => {
      try {
        const res = await fetch(`${API_BASE_URL}${url}`, { signal: abort.signal });
        const data: unknown = res.ok ? await res.json() : null;
        finish(isResultDiff(data) ? { status: 'ok', data } : { status: 'error' });
      } catch {
        finish({ status: 'error' });
      }
    })();
    return () => abort.abort();
  }, [url]);
  return entry.url === url ? entry.state : { status: 'loading' };
}

/**
 * The changed files and the coloured diff, or why they are not shown.
 *
 * @param props.state - From {@link useScreenResultDiff}.
 */
export function ScreenMockResultDiff({ state }: { state: ResultDiffState }) {
  const t = useTranslations('screenMockResult');
  return (
    <article className="rounded-lg border border-zinc-200 p-2 dark:border-zinc-700">
      <h3 className="mb-1.5 text-xs font-semibold text-zinc-600 dark:text-zinc-300">
        {t('diffTitle')}
      </h3>
      {state.status === 'loading' && (
        <p role="status" className="text-xs text-zinc-500 dark:text-zinc-400">
          {t('diffLoading')}
        </p>
      )}
      {state.status === 'error' && (
        <p
          role="alert"
          className="rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-xs text-red-800 dark:border-red-800 dark:bg-red-950/40 dark:text-red-200"
        >
          {t('diffError')}
        </p>
      )}
      {state.status === 'ok' && (
        <>
          <ul
            aria-label={t('diffFiles')}
            className="mb-2 break-all pl-1 font-mono text-sm text-zinc-700 dark:text-zinc-300"
          >
            {state.data.files.map((file) => (
              <li key={file}>{file}</li>
            ))}
          </ul>
          <pre
            // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
            tabIndex={0}
            aria-label={t('diffLabel')}
            className="max-h-[60vh] overflow-auto rounded-lg border border-zinc-300 bg-zinc-50 font-mono text-sm leading-normal focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 dark:border-zinc-600 dark:bg-zinc-900"
          >
            <code>
              {classifyDiffLines(state.data.diff).map((line, i) => (
                <span
                  key={i}
                  className={`block whitespace-pre-wrap break-all px-2 ${LINE_CLASS[line.kind]}`}
                >
                  {line.text || ' '}
                </span>
              ))}
            </code>
          </pre>
          {state.data.truncatedLines > 0 && (
            <p className="mt-1.5 text-xs text-zinc-500 dark:text-zinc-400">
              {t('diffTruncated', { count: state.data.truncatedLines })}
            </p>
          )}
        </>
      )}
    </article>
  );
}
