'use client';
/**
 * ReplyConfirmCard
 *
 * "1588 の質問に A で答えて" as a card: the task, each question with the option
 * ラピ preselected, the warnings an option carries, and one button. Nothing
 * is sent until the person presses it, and the button stays disabled while
 * any question is left without an answer.
 */
import { useEffect, useRef } from 'react';
import { useTranslations } from 'next-intl';
import { MessageSquareReply } from 'lucide-react';
import { useReplyConfirm, type ReplyQuestion, type ReplyAnswer } from './useReplyConfirm';

interface Props {
  /** The sentence routed here. / 振り分けられた文 */
  handedOver?: string;
  /** The task last named in the thread. / 直前に出たタスク */
  recentTaskId?: number;
}

const NOTE_KEYS = { keyMissing: 'keyMissing', noRecommendation: 'noRecommendation' } as const;

function QuestionBlock({
  q,
  answer,
  onChange,
}: {
  q: ReplyQuestion;
  answer: ReplyAnswer;
  onChange: (patch: Partial<ReplyAnswer>) => void;
}) {
  const t = useTranslations('rapiSupervisor.reply');
  return (
    <fieldset className="space-y-1 rounded-md border border-zinc-200 p-2 dark:border-zinc-700">
      <legend className="px-1 text-xs font-medium text-zinc-700 dark:text-zinc-200">
        {q.id}: {q.summary}
      </legend>
      {q.note && q.note in NOTE_KEYS && (
        <p className="text-[10px] text-amber-700 dark:text-amber-400">
          {t(NOTE_KEYS[q.note as keyof typeof NOTE_KEYS])}
        </p>
      )}
      {q.options.map((o) => (
        <label key={o.key} className="flex items-start gap-1.5 text-xs">
          <input
            type="radio"
            aria-label={`${o.key}. ${o.label}`}
            name={`reply-${q.id}`}
            checked={answer.key === o.key}
            onChange={() => onChange({ key: o.key })}
          />
          <span className="text-zinc-700 dark:text-zinc-200">
            {o.key}. {o.label}
            {q.recommended === o.key && (
              <span className="ml-1 text-[10px] text-indigo-600 dark:text-indigo-400">
                {t('recommended')}
              </span>
            )}
            {o.warnings.map((w) => (
              <span
                key={w}
                data-warning={w}
                className="ml-1 text-[10px] text-amber-700 dark:text-amber-400"
              >
                {t(w)}
              </span>
            ))}
          </span>
        </label>
      ))}
      {(q.freeTextRequired || q.options.length === 0) && (
        <textarea
          rows={2}
          aria-label={t('freeText')}
          placeholder={t('freeTextPlaceholder')}
          value={answer.freeText}
          onChange={(e) => onChange({ freeText: e.target.value, key: null })}
          className="w-full rounded-md border border-zinc-200 bg-white px-2 py-1 text-xs dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-100"
        />
      )}
    </fieldset>
  );
}

/**
 * @param props - The handed-over sentence and the recent task / 振り分けられた文と直前のタスク
 */
export function ReplyConfirmCard({ handedOver, recentTaskId }: Props) {
  const t = useTranslations('rapiSupervisor.reply');
  const r = useReplyConfirm();
  const { propose } = r;
  const askedFor = useRef<string | null>(null);

  useEffect(() => {
    if (!handedOver || askedFor.current === handedOver) return;
    askedFor.current = handedOver;
    void propose(handedOver, recentTaskId);
  }, [handedOver, propose, recentTaskId]);

  const d = r.draft;
  return (
    <div className="space-y-2 p-2 text-sm" data-testid="rapi-reply-confirm">
      <div className="flex items-center gap-1.5 font-medium text-zinc-700 dark:text-zinc-200">
        <MessageSquareReply className="h-4 w-4" aria-hidden />
        {t('title')}
      </div>
      {r.loading && <p className="text-xs text-zinc-500">{t('loading')}</p>}
      {r.error && <p className="text-xs text-red-600 dark:text-red-400">{t('error')}</p>}
      {d?.status === 'none' && <p className="text-xs text-zinc-500">{t('none')}</p>}
      {d?.status === 'notFound' && <p className="text-xs">{t('notFound', { id: d.taskId })}</p>}
      {d?.status === 'notAwaiting' && (
        <p className="text-xs">
          {t('notAwaiting', { id: d.taskId, stage: d.workflowStatus ?? '-' })}
          <span className="block text-[10px] text-zinc-400">{t('inputHint')}</span>
        </p>
      )}
      {d?.status === 'noBlock' && <p className="text-xs">{t('noBlock', { id: d.taskId })}</p>}
      {d?.status === 'choose' && handedOver && (
        <div className="space-y-1">
          <p className="text-xs">{t('choose')}</p>
          {d.candidates.map((c) => (
            <button
              key={c.id}
              type="button"
              onClick={() => void propose(handedOver, c.id)}
              className="block text-left text-xs text-indigo-600 hover:underline dark:text-indigo-400"
            >
              #{c.id} {c.title}
            </button>
          ))}
        </div>
      )}
      {d?.status === 'ready' && (
        <>
          <p className="text-xs text-zinc-600 dark:text-zinc-300">
            #{d.taskId} {d.title}
          </p>
          {d.questions.map((q, i) => (
            <QuestionBlock
              key={q.id}
              q={q}
              answer={r.answers[i] ?? { key: null, freeText: '' }}
              onChange={(patch) => r.choose(i, patch)}
            />
          ))}
          {!r.complete && <p className="text-[10px] text-amber-700">{t('unselected')}</p>}
          {r.sent?.ok ? (
            <p className="text-xs text-emerald-700 dark:text-emerald-400">{t('sent')}</p>
          ) : (
            <button
              type="button"
              onClick={() => void r.send()}
              disabled={!r.complete || r.sending}
              className="w-full rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {r.sending ? t('sending') : t('confirm')}
            </button>
          )}
          {r.sent && !r.sent.ok && (
            <p className="text-xs text-red-600 dark:text-red-400">
              {t('failed', { status: r.sent.status })}
            </p>
          )}
        </>
      )}
    </div>
  );
}
