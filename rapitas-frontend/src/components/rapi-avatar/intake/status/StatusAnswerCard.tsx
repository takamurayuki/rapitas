'use client';
/**
 * StatusAnswerCard
 *
 * ラピ's answer to a status question — what is running, why a task is
 * stopped, which questions wait, the bounce rate, CI — section by section,
 * exactly as `POST /assistant/status` composed it from the database and the
 * cycle log. Reads only; nothing on this card changes anything.
 */
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Telescope } from 'lucide-react';
import { API_BASE_URL } from '@/utils/api';
import { createLogger } from '@/lib/logger';

const logger = createLogger('rapi-status');

/** One section of the answer. Mirrors the backend's `StatusSection`. */
export interface StatusSection {
  key: string;
  lines: string[];
  failed?: boolean;
  notes?: string[];
}

interface StatusAnswer {
  focus: string;
  taskId: number | null;
  sections: StatusSection[];
}

const SECTION_KEYS = [
  'slots',
  'awaitingCi',
  'awaitingApproval',
  'task',
  'agent',
  'hold',
  'questions',
  'ci',
  'bounces',
  'bounceRate',
  'unreadNotices',
  'dailyReport',
] as const;

// Sections whose failed line also names the section, so it reads on its own.
const NAMED_FAILURE_KEYS: readonly string[] = ['unreadNotices', 'dailyReport'];

interface Props {
  /** The sentence routed here. / 振り分けられた文 */
  handedOver?: string;
}

/**
 * @param props - The handed-over sentence / 振り分けられた文
 */
export function StatusAnswerCard({ handedOver }: Props) {
  const t = useTranslations('rapiSupervisor.status');
  const [answer, setAnswer] = useState<StatusAnswer | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  // One read per sentence: a re-render must not ask again.
  const askedFor = useRef<string | null>(null);

  useEffect(() => {
    if (!handedOver || askedFor.current === handedOver) return;
    askedFor.current = handedOver;
    let cancelled = false;
    setLoading(true);
    setError(false);
    void (async () => {
      try {
        const res = await fetch(`${API_BASE_URL}/assistant/status`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: handedOver }),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = (await res.json()) as StatusAnswer;
        if (!cancelled) setAnswer(data);
      } catch (err) {
        logger.warn({ err }, 'status answer failed');
        if (!cancelled) setError(true);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [handedOver]);

  const title = (key: string) =>
    (SECTION_KEYS as readonly string[]).includes(key) ? t(`section.${key}` as never) : key;

  const failedLine = (key: string) =>
    NAMED_FAILURE_KEYS.includes(key) ? `${title(key)}: ${t('failed')}` : t('failed');

  return (
    <div className="space-y-2 p-2 text-sm" data-testid="rapi-status-answer">
      <div className="flex items-center gap-1.5 font-medium text-zinc-700 dark:text-zinc-200">
        <Telescope className="h-4 w-4" aria-hidden />
        {t('title')}
      </div>
      {loading && <p className="text-xs text-zinc-500 dark:text-zinc-400">{t('loading')}</p>}
      {error && <p className="text-xs text-red-600 dark:text-red-400">{t('error')}</p>}
      {answer?.sections.map((s) => (
        <section
          key={s.key}
          data-status-section={s.key}
          // The rule separates the work above from the notices below.
          className={`space-y-0.5 ${
            s.key === 'unreadNotices' ? 'border-t border-zinc-200 pt-2 dark:border-zinc-700' : ''
          }`}
        >
          <h4 className="text-[11px] font-semibold text-zinc-500 dark:text-zinc-400">
            {title(s.key)}
          </h4>
          <ul className="space-y-0.5">
            {s.lines.map((line, i) => (
              <li
                key={`${s.key}-${i}`}
                className={`text-xs whitespace-pre-wrap ${
                  s.failed
                    ? 'text-amber-700 dark:text-amber-400'
                    : 'text-zinc-700 dark:text-zinc-200'
                }`}
              >
                {s.failed ? failedLine(s.key) : line}
              </li>
            ))}
          </ul>
          {s.notes?.map((note, i) => (
            <p key={`${s.key}-note-${i}`} className="text-[10px] text-zinc-400 dark:text-zinc-500">
              {note}
            </p>
          ))}
        </section>
      ))}
    </div>
  );
}
