'use client';
// WorkflowTabBar

import { Clock, RefreshCw, CheckCircle2, HelpCircle, Hourglass } from 'lucide-react';
import { PlanRevisionRequest } from './PlanRevisionRequest';
import { useTranslations } from 'next-intl';
import type { WorkflowStatus } from '@/types';
import type { WorkflowTab, WorkflowTabId, WorkflowTabStatus } from './workflow-viewer-utils';
import { formatDateTime } from '@/utils/date';
import {
  effectiveVerifyReview,
  postVerifyAfterReview,
  VERIFY_REVIEW_TONE,
  type VerifyReviewState,
} from './viewer/verify-review';

interface WorkflowTabBarProps {
  /** Tabs to display (filtered by the current workflow mode) */
  tabs: WorkflowTab[];
  /** Currently selected tab id */
  activeTab: WorkflowTabId;
  /** Whether each tab has a corresponding file */
  tabStatus: WorkflowTabStatus;
  /** Resolved effective status used to determine badge visibility */
  effectiveStatus: WorkflowStatus | null;
  /** Number of pending Q&A questions (badged on the Q&A tab). / Q&A質問数 */
  questionCount?: number;
  /** Called when user clicks a tab */
  onTabChange: (tab: WorkflowTabId) => void;
  /** Active file's last-modified time; undefined when no file is shown. */
  lastModified?: string | null;
  /** Manual reload trigger (rendered at the right of the tab row). */
  onRefetch?: () => void;
  /** Whether a reload is in flight. */
  isRefetching?: boolean;
  /**
   * Tab currently being regenerated after a phase-critic rejection (see
   * WorkflowViewer's criticRejectionPhase). While its file is absent this
   * tab shows a "regenerating" indicator instead of nothing, so the empty
   * state doesn't read as "the file was lost".
   */
  regeneratingTab?: 'research' | 'plan' | null;
  /**
   * Task id — enables the plan-revision request. Shown only while the PLAN tab
   * is selected: it acts on plan.md, so offering it from another tab would be
   * ambiguous about what is being revised.
   */
  taskId?: number;
  /** The implementer's self-verification passed on the current code. / 現在のコードで自己検証が合格 */
  implementationVerified?: boolean;
  /** Independent review of the saved verify.md. / 保存した検証の審査状態 */
  verifyReview?: VerifyReviewState | null;
  /** Coarse state after the diff review passed; keeps the verify check on. / 検証後の状態 */
  postVerify?: string | null;
}

/**
 * Tab navigation bar for workflow file types.
 *
 * @param tabs - Tab definitions visible in the current mode
 * @param activeTab - Currently selected tab
 * @param tabStatus - Map of file-type to existence flag
 * @param effectiveStatus - Current workflow status for badge logic
 * @param onTabChange - Tab-selection handler / タブ選択ハンドラ
 */
export function WorkflowTabBar({
  tabs,
  activeTab,
  tabStatus,
  effectiveStatus,
  questionCount = 0,
  onTabChange,
  lastModified,
  onRefetch,
  isRefetching,
  regeneratingTab = null,
  taskId,
  implementationVerified = false,
  verifyReview = null,
  postVerify = null,
}: WorkflowTabBarProps) {
  const t = useTranslations('workflow');
  const tAutoRun = useTranslations('autoRun');
  const updatedLabel =
    lastModified === undefined
      ? null
      : `${t('tabBar.updated')} ${lastModified ? formatDateTime(lastModified) : t('planApprovalModal.unknown')}`;
  return (
    // Sticky below the task-detail toolbar (top-11) so the tabs stay reachable
    // while scrolling the file; the in-file TOC sticks just beneath this bar.
    <div className="sticky top-11 z-[6] flex items-center justify-between border-b border-zinc-200 bg-white dark:border-zinc-700 dark:bg-indigo-dark-900">
      {/* min-w-0 lets the row shrink below its content (a flex child defaults
          to min-width:auto). Deliberately NOT an overflow container: making it
          one changes the formatting context inside a sticky bar, which is a
          layout risk that was not buying a fix for anything observed. */}
      <nav className="flex min-w-0 flex-1">
        {tabs.map((tab) => {
          const isActive = activeTab === tab.id;
          // NOTE: A saved verify.md is not a pass (task 1688): the check needs
          // verify_done / completed and no pending or held review. A report body
          // is saved while work goes on, so its check waits for the same pass.
          const needsPass = tab.id === 'verify' || tab.id === 'report';
          const review = needsPass ? effectiveVerifyReview(effectiveStatus, verifyReview) : null;
          // NOTE: Verification ends when the diff review passes. The stages after it
          // (final checks, develop sync, push and PR) deliver the verified work; the
          // workflow status badge names them, and this tab shows its check (2026-12-08).
          // NOTE: Judged from postVerify too, so a failing push or a CI wait cannot take the check back.
          const pastReview =
            needsPass && !!postVerifyAfterReview(effectiveStatus, verifyReview, postVerify);
          const reviewBadge = tab.id === 'verify' && review && !pastReview ? review : null;
          const verifyPassed =
            pastReview ||
            (!review && (effectiveStatus === 'verify_done' || effectiveStatus === 'completed'));
          // The implement tab has no artifact. It is done once the implementer's own
          // self-verification passed on the current code, or once the task is past the
          // implementer phase. NOT verify.md's existence — that stays during a repair
          // round (`plan_approved`) while the code is being reworked.
          // NOTE: `in_progress` counts (2026-12-09). It is entered only when the
          // implementer phase completed, and the self-verification alone lost the
          // check there: merging develop in after the diff review changes the files
          // the task touched, and a job still running is not a pass yet.
          const hasContent =
            tab.id === 'implement'
              ? implementationVerified ||
                effectiveStatus === 'in_progress' ||
                effectiveStatus === 'verify_done' ||
                effectiveStatus === 'completed'
              : tabStatus[tab.id];
          const isDone = hasContent && (!needsPass || verifyPassed);
          const TabIcon = tab.icon;
          // Attention badges: a plan awaiting approval, or a question awaiting the
          // user's answer. While awaiting an answer the Q&A tab must NOT show the
          // "done" check (that wrongly reads as answered) — show 要回答 instead; the
          // check appears only once the question has been answered/resolved.
          const planNeedsApproval =
            tab.id === 'plan' && effectiveStatus === 'plan_created' && hasContent;
          const questionNeedsAnswer =
            tab.id === 'question' && effectiveStatus === 'awaiting_question' && hasContent;
          const needsAttention = planNeedsApproval || questionNeedsAnswer;
          // The "done" check and the question count are mutually exclusive: once
          // answered (check shown) the count is stale noise, so suppress it.
          const showDoneCheck = hasContent && !needsAttention;
          // The phase-critic gate archives a rejected research.md/plan.md, so
          // the file briefly reports !hasContent while it regenerates. Without
          // this the tab would look identical to "never produced" (see the
          // final `null` branch below).
          const isRegenerating = !hasContent && tab.id === regeneratingTab;

          return (
            <button
              key={tab.id}
              onClick={() => onTabChange(tab.id)}
              className={`relative flex items-center gap-2 whitespace-nowrap py-3 px-3 lg:px-5 border-b-2 text-sm font-medium transition-colors ${
                isActive
                  ? 'border-indigo-500 text-indigo-600 dark:text-indigo-400'
                  : 'border-transparent text-zinc-500 dark:text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-300 hover:border-zinc-300'
              }`}
            >
              <TabIcon className="h-4 w-4" />
              <span>{tab.label}</span>
              {/* Question count: lets the user see at a glance how many questions
                  await before opening the tab. Hidden once answered (the done
                  check takes over) per user request. */}
              {tab.id === 'question' && questionCount > 0 && !showDoneCheck && (
                <span className="flex h-4 min-w-[1rem] items-center justify-center rounded-full bg-amber-500 px-1 text-[10px] font-bold text-white">
                  {questionCount}
                </span>
              )}
              {
                needsAttention ? (
                  <span className="flex items-center gap-1 px-1.5 py-0.5 bg-amber-100 dark:bg-amber-800/50 text-amber-700 dark:text-amber-300 text-[10px] font-medium rounded-full">
                    {questionNeedsAnswer ? (
                      <HelpCircle className="h-2.5 w-2.5" />
                    ) : (
                      <Clock className="h-2.5 w-2.5" />
                    )}
                    {questionNeedsAnswer ? t('tabBar.answerNeeded') : tAutoRun('awaitingApproval')}
                  </span>
                ) : reviewBadge ? (
                  <span
                    data-testid="verify-review-badge"
                    title={tAutoRun(`verifyReview.${reviewBadge}Tooltip`)}
                    className={`flex items-center gap-1 px-1.5 py-0.5 text-[10px] font-medium rounded-full ${VERIFY_REVIEW_TONE[reviewBadge].badge}`}
                  >
                    <Hourglass className="h-2.5 w-2.5" />
                    {tAutoRun(`verifyReview.${reviewBadge}`)}
                  </span>
                ) : isDone ? (
                  // A filled check reads as "this phase is done" — the previous
                  // solid green dot looked like a live/active status light.
                  <CheckCircle2 className="h-4 w-4 text-green-500 dark:text-green-400" />
                ) : isRegenerating ? (
                  <span className="flex items-center gap-1 px-1.5 py-0.5 bg-amber-100 dark:bg-amber-800/50 text-amber-700 dark:text-amber-300 text-[10px] font-medium rounded-full">
                    <RefreshCw className="h-2.5 w-2.5 animate-spin" />
                    {t('tabBar.regenerating')}
                  </span>
                ) : null
                // Not produced yet (and not regenerating): show nothing — an
                // in-progress phase surfaces its own loading indicator elsewhere.
              }
            </button>
          );
        })}
      </nav>
      {onRefetch && (
        <div className="flex shrink-0 items-center gap-2 px-3 text-xs text-zinc-500 dark:text-zinc-400">
          {activeTab === 'plan' && tabStatus.plan && typeof taskId === 'number' && (
            <PlanRevisionRequest taskId={taskId} onRequested={onRefetch} />
          )}
          {/* Hidden on narrow widths so it does not squeeze the tabs; the reload
              button's tooltip still carries it. */}
          {updatedLabel && (
            <span className="hidden whitespace-nowrap xl:inline">{updatedLabel}</span>
          )}
          <button
            onClick={onRefetch}
            disabled={isRefetching}
            title={updatedLabel ? `${t('tabBar.reload')} · ${updatedLabel}` : t('tabBar.reload')}
            aria-label={t('tabBar.reload')}
            className="text-zinc-500 transition-colors hover:text-zinc-600 disabled:opacity-50 dark:hover:text-zinc-300"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${isRefetching ? 'animate-spin' : ''}`} />
          </button>
        </div>
      )}
    </div>
  );
}
