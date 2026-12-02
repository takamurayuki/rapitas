'use client';
/**
 * AutoRunRework
 *
 * The strip's 「差し戻し N回」 badge. The route of the latest send-back
 * (「検証 → 実装」) shows only in a popover on hover or focus, with the arrow as
 * an icon, so the strip stays on one line (asked 2026-12-03). Not responsible
 * for working out the phases; the strip passes them in.
 */
import { ArrowRight, Repeat } from 'lucide-react';
import { useTranslations } from 'next-intl';

/**
 * Render the send-back count and its route popover.
 *
 * @param props.count - Send-backs so far / 差し戻しの回数
 * @param props.from - Phase the latest send-back left, translated, or null / 戻された元の段階
 * @param props.to - Phase it went back to, translated, or null / 戻った先の段階
 * @returns The badge / バッジ
 */
export function AutoRunRework({
  count,
  from,
  to,
}: {
  count: number;
  from: string | null;
  to: string | null;
}) {
  const t = useTranslations('autoRun');
  const label = t('progress.rework', { count });
  const route = from && to;
  // A button only when there is a route to open, so keyboard users can reach the popover.
  const Tag = route ? 'button' : 'span';
  return (
    <Tag
      {...(route ? { type: 'button' as const } : {})}
      data-testid="auto-run-rework"
      aria-label={route ? t('progress.reworkWithRoute', { count, from, to }) : undefined}
      className="group relative inline-flex cursor-default items-center gap-1 bg-transparent p-0 text-xs whitespace-nowrap text-amber-600 dark:text-amber-400"
    >
      {/* Repeat = 修復反復 (ICON_POLICY): the same concept, counted per task. */}
      <Repeat className="h-3.5 w-3.5" aria-hidden="true" />
      <span className="font-medium">{label}</span>
      {route && (
        <span
          data-testid="auto-run-rework-route"
          role="tooltip"
          className="invisible absolute top-full left-0 z-20 mt-1 inline-flex items-center gap-1 rounded-md border border-zinc-200 bg-white px-2 py-1 text-zinc-700 shadow-sm group-focus-within:visible group-hover:visible dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200"
        >
          <span>{from}</span>
          {/* ArrowRight = 段階の移り（差し戻しの元から先） (ICON_POLICY). */}
          <ArrowRight className="h-3 w-3" aria-hidden="true" />
          <span>{to}</span>
        </span>
      )}
    </Tag>
  );
}
