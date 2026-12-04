/**
 * strip-visibility
 *
 * When the auto-run progress strip is drawn. Shared by the toolbar (which
 * mounts it) and the strip itself, so the two cannot disagree.
 */
import type { AutoRunStatus } from '@/hooks/workflow/useThemeAutoRun';

/**
 * The strip shows while auto-run is on, and also while it is off as long as
 * tasks still wait for CI or a plan approval — otherwise nothing on screen
 * would say so.
 *
 * @param data - Auto-run status and the waiting lists, or null / 状態と待ちの一覧
 * @returns True when the strip should be drawn / 帯を出すなら true
 */
export function isProgressStripVisible(
  data: {
    autoRun: { status: AutoRunStatus };
    awaitingCi?: readonly unknown[];
    awaitingApproval?: readonly unknown[];
  } | null,
): boolean {
  if (!data) return false;
  const { status } = data.autoRun;
  const waiting = (data.awaitingCi?.length ?? 0) + (data.awaitingApproval?.length ?? 0);
  return status === 'running' || status === 'paused' || waiting > 0;
}
