/**
 * ci-run-notification-icons
 *
 * Icon and colour of the notification types raised while an auto-run task yields
 * its slot to a red-CI repair (task 1554). Split out of notification-type-icons.ts
 * for the file-size limit. Glyph meaning is registered in .claude/icon-policy.
 */
import { OctagonPause, type LucideIcon } from 'lucide-react';

/** Colour classes per CI-run notification type. */
export const CI_RUN_COLORS: Record<string, string> = {
  auto_run_ci_repair_preempted:
    'bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-400',
};

/** Glyph per CI-run notification type. */
export const CI_RUN_ICONS: Record<string, LucideIcon> = {
  auto_run_ci_repair_preempted: OctagonPause,
};
