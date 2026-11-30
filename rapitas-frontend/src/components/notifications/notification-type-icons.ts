/**
 * Notification type icons and i18n resolution
 *
 * Maps `Notification.type` (a free-form string from the backend — see
 * `NotificationType` in notification-service.ts) to a lucide glyph/color pair
 * and resolves the displayed title/message from `metadata.i18n` when present,
 * falling back to the stored (legacy) title/message otherwise.
 */
import {
  BadgeCheck,
  Bell,
  BookOpen,
  CalendarClock,
  Check,
  CheckCircle2,
  CircleAlert,
  CircleOff,
  Combine,
  Eye,
  Files,
  FileText,
  FileWarning,
  GitFork,
  GitMerge,
  GitPullRequestArrow,
  Hammer,
  Hourglass,
  Layers3,
  Library,
  MessageSquareHeart,
  ListPlus,
  Megaphone,
  MessageSquareWarning,
  OctagonAlert,
  PiggyBank,
  PlayCircle,
  PowerOff,
  RefreshCw,
  Play,
  ShieldCheck,
  Siren,
  SkipForward,
  SquarePause,
  Sunrise,
  Thermometer,
  ThumbsUp,
  Timer,
  TimerOff,
  TriangleAlert,
  Unlock,
  UserCheck,
  Waves,
  type LucideIcon,
} from 'lucide-react';
import { FALLBACK_COLOR, typeColors } from './notification-type-colors';

/**
 * Lucide glyph per notification type — see ICON_POLICY.md §3 for the meaning
 * each glyph owns project-wide.
 */
const typeIconComponents: Record<string, LucideIcon> = {
  approval_request: BadgeCheck,
  task_created: ListPlus,
  task_completed: Check,
  agent_error: TriangleAlert,
  daily_summary: FileText,
  pr_review_requested: Eye,
  knowledge_extracted: Library,
  knowledge_reminder: BookOpen,
  goal_reflection_prompt: MessageSquareHeart,
  worker_health_deviation: Waves,
  usage_budget_threshold: PiggyBank,
  agent_execution_started: PlayCircle,
  daily_report: Sunrise,
  auto_run_awaiting_approval: Hourglass,
  auto_run_awaiting_answer: Hourglass,
  auto_run_ci_repair_parked: SquarePause,
  auto_run_ci_repair_resumed: Play,
  auto_run_hang_backstop: TimerOff,
  auto_run_task_skipped: SkipForward,
  auto_run_task_vanished: Bell,
  auto_run_all_blocked: OctagonAlert,
  auto_run_stall_released: Unlock,
  auto_run_queue_starved: Layers3,
  auto_run_queue_stalled: Layers3,
  auto_run_zero_progress: CircleOff,
  auto_run_resource_hold: Thermometer,
  auto_run_all_done: CheckCircle2,
  auto_run_idle_stopped: PowerOff,
  blocked_escalation: OctagonAlert,
  blocked_escalation_needs_answer: OctagonAlert,
  auto_merge_success: GitMerge,
  auto_merge_failed: CircleAlert,
  auto_merge_timeout: CircleAlert,
  auto_merge_exhausted: CircleAlert,
  auto_merge_ci_failed: CircleAlert,
  auto_merge_ci_repair: Hammer,
  auto_merge_ci_repair_no_diff: Hammer,
  auto_merge_conflict_filed: GitFork,
  auto_merge_conflict_unresolved: GitFork,
  base_sync_conflict_unresolved: GitFork,
  base_sync_reverify_failed: GitFork,
  duplicate_open_prs: Files,
  pr_ci_completed: CheckCircle2,
  auto_pr_created: GitPullRequestArrow,
  auto_pr_merged: GitMerge,
  auto_pr_merge_failed: CircleAlert,
  auto_pr_identity_mismatch: CircleAlert,
  canary_triggered: Siren,
  approval_requested: BadgeCheck,
  approval_completed: ShieldCheck,
  agent_execution_completed: CheckCircle2,
  agent_execution_complete: CheckCircle2,
  agent_execution_failed: TriangleAlert,
  // NOTE: Play, not RotateCw — RotateCw already means server restart and image
  // rotation; resuming an execution is Play everywhere else (ExecutionItem).
  agent_execution_resumed: Play,
  pr_approved: ThumbsUp,
  pr_changes_requested: MessageSquareWarning,
  github_sync_complete: RefreshCw,
  task_assigned: UserCheck,
  pomodoro_completed: Timer,
  schedule_reminder: CalendarClock,
  contradiction_detected: FileWarning,
  consolidation_completed: Combine,
  system: Megaphone,
};

/** Icon + background color for a notification's circular badge. */
export interface NotificationIconResolution {
  Icon: LucideIcon;
  colorClass: string;
}

/**
 * Resolve the icon and color for a notification type. Types rendered by the
 * inline-SVG branches in `NotificationContent` (the original 9) are not in
 * `typeIconComponents` — callers there should skip this resolver. Unknown
 * types fall back to a neutral Bell so no notification is ever iconless.
 *
 * @param type - `Notification.type` value. / 通知タイプ
 * @returns The glyph component and its background color class. / グリフと背景色クラス
 */
export function resolveNotificationIcon(
  type: string | undefined | null,
): NotificationIconResolution {
  const Icon = (type && typeIconComponents[type]) || Bell;
  const colorClass = (type && typeColors[type]) || FALLBACK_COLOR;
  return { Icon, colorClass };
}

/** i18n pointer stored in `Notification.metadata.i18n` — see notification-i18n.ts (backend). */
export interface NotificationI18nRef {
  key: string;
  /** ICU MessageFormat only accepts these value types — matches next-intl's Translator signature. */
  params?: Record<string, string | number | Date>;
}

/**
 * Extract `metadata.i18n` from a notification's metadata field, tolerating
 * both the raw DB JSON string and an already-parsed object.
 *
 * @param metadata - Notification metadata as stored/received. / 通知メタデータ
 * @returns The i18n pointer, or null when absent/unparseable. / i18n参照(無ければnull)
 */
export function extractNotificationI18n(
  metadata: string | Record<string, unknown> | null | undefined,
): NotificationI18nRef | null {
  try {
    const obj = typeof metadata === 'string' ? (JSON.parse(metadata) as unknown) : metadata;
    const i18n = (obj as { i18n?: unknown } | null | undefined)?.i18n;
    if (!i18n || typeof i18n !== 'object') return null;
    const key = (i18n as { key?: unknown }).key;
    if (typeof key !== 'string' || key.length === 0) return null;
    const params = (i18n as { params?: unknown }).params;
    return {
      key,
      params:
        params && typeof params === 'object'
          ? (params as Record<string, string | number | Date>)
          : undefined,
    };
  } catch {
    return null;
  }
}

/** Resolved display text for a notification. */
export interface ResolvedNotificationText {
  title: string;
  message: string;
}

/**
 * Resolve a notification's displayed title/message: translated via
 * `metadata.i18n` when present (re-renders on locale change), otherwise the
 * stored (legacy) title/message untouched.
 *
 * @param t - next-intl translator for the `notification` namespace. / 翻訳関数
 * @param notification - Notification fields needed to resolve text. / 対象通知
 * @returns The title/message to render. / 表示用タイトルとメッセージ
 */
export function resolveNotificationText(
  t: (key: string, params?: Record<string, string | number | Date>) => string,
  notification: {
    title: string;
    message: string;
    metadata?: string | Record<string, unknown> | null;
  },
): ResolvedNotificationText {
  const i18n = extractNotificationI18n(notification.metadata);
  if (!i18n || !i18n.key.endsWith('.title')) {
    return { title: notification.title, message: notification.message };
  }
  // The backend stores the FULL path (notification.types.x.title) while `t`
  // is already scoped to the `notification` namespace — passing it unchanged
  // resolved notification.notification.types... and rendered the raw key.
  const titleKey = i18n.key.replace(/^notification\./, '');
  const messageKey = titleKey.replace(/\.title$/, '.message');
  try {
    const title = t(titleKey, i18n.params);
    const message = t(messageKey, i18n.params);
    // next-intl returns the key path (no throw) on a missing message — fall
    // back to the stored strings instead of showing the raw key to the user.
    if (title.includes('.title') || message.includes('.message')) {
      return { title: notification.title, message: notification.message };
    }
    return { title, message };
  } catch {
    return { title: notification.title, message: notification.message };
  }
}
