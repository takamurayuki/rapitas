/**
 * ScreenMockPriorComments
 *
 * The comments of the earlier rounds, as a numbered list with a plain-words description of
 * each place, shown above a re-drawn mock. They are text only and are not laid over the new
 * mock (its elements may have moved). Not responsible for adding comments.
 */

import { useTranslations } from 'next-intl';
import type { MockComment } from './screen-mock-frame-answer';
import { describeTarget } from './ScreenMockCommentPopover';

/**
 * Previous comments list.
 *
 * @param props.comments - Comments so far / これまでのコメント
 */
export function ScreenMockPriorComments({ comments }: { comments: MockComment[] }) {
  const t = useTranslations('workflow.screenMock');
  if (comments.length === 0) return null;
  return (
    <section
      aria-label={t('priorTitle')}
      data-testid="screen-mock-prior-comments"
      className="rounded-lg border border-zinc-200 bg-zinc-50 p-3 text-sm dark:border-zinc-700 dark:bg-zinc-900"
    >
      <h4 className="mb-1 text-xs font-medium text-zinc-700 dark:text-zinc-300">
        {t('priorTitle')}
      </h4>
      <ol className="flex flex-col gap-1.5">
        {comments.map((c, i) => (
          <li key={i} className="text-zinc-800 dark:text-zinc-200">
            <span className="font-medium">{i + 1}.</span>{' '}
            <span className="text-xs text-zinc-600 dark:text-zinc-400">
              {c.target ? describeTarget(c.target, t) : t('priorWhole')}
            </span>
            <p className="whitespace-pre-wrap break-words">{c.text}</p>
          </li>
        ))}
      </ol>
    </section>
  );
}
