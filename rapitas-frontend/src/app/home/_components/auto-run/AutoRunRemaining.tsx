'use client';
/**
 * AutoRunRemaining
 *
 * The strip's 「残り N件 · 経過」. When it does not fit it stays rendered but
 * invisible and out of the flow, so its width can still be measured and it can
 * come back when the strip is wide enough again (fit-one-line). Not responsible
 * for that decision.
 */
import type { RefObject } from 'react';
import { useTranslations } from 'next-intl';

/**
 * Render the remaining backlog and elapsed time.
 *
 * @param props.count - Remaining backlog / 残りのタスク数
 * @param props.elapsed - Elapsed time text, or null / 経過時間の表示
 * @param props.fits - Whether it is shown / 表示するか
 * @param props.remainingRef - Ref used to measure it / 幅を測るための ref
 * @returns The span / span
 */
export function AutoRunRemaining({
  count,
  elapsed,
  fits,
  remainingRef,
}: {
  count: number;
  elapsed: string | null;
  fits: boolean;
  remainingRef: RefObject<HTMLSpanElement | null>;
}) {
  const t = useTranslations('autoRun');
  return (
    <span
      ref={remainingRef}
      data-testid="auto-run-remaining"
      data-fits={fits}
      aria-hidden={fits ? undefined : true}
      // NOTE: invisible + absolute instead of display:none — the width must stay measurable.
      className={`text-xs whitespace-nowrap text-zinc-500 dark:text-zinc-400 ${
        fits ? 'ml-auto' : 'pointer-events-none invisible absolute top-0 left-0'
      }`}
    >
      {t('progress.remaining', { count })}
      {elapsed && (
        <>
          <span aria-hidden="true"> · </span>
          {elapsed}
        </>
      )}
    </span>
  );
}
