'use client';
// WorkflowBanners

import { ShieldCheck, Loader2, AlertCircle, RefreshCw, Play } from 'lucide-react';
import { useTranslations } from 'next-intl';
import type { WorkflowStatus, WorkflowRoleConfig } from '@/types';
import { getStatusToNextRole } from './workflow-viewer-utils';
import type { WorkflowMode } from './CompactWorkflowSelector';
import { useWorkflowApproval } from '@/hooks/workflow/useWorkflowApproval';
import { usePlanApprovalRequirements } from '@/hooks/workflow/usePlanApprovalRequirements';

interface PlanApprovalBannerProps {
  taskId: number;
  onApproved: (newStatus: string) => void;
  onOpenApproval: () => void;
  planVersion?: string | null;
}

/**
 * Banner shown when a plan is awaiting user approval. Its button approves the
 * plan at once (user request, 2026-12-09); the dialog with the plan text and
 * the reject action stays behind the button under the plan itself. A plan that
 * needs a human reason is the exception: the button opens that dialog and sends
 * nothing (task 2282).
 *
 * @param taskId - Task whose plan waits / 承認待ちのタスク
 * @param onApproved - Receives the status after the approval / 承認後の状態を受け取る
 * @param onOpenApproval - Opens the approval dialog / 承認の画面を開く
 * @param planVersion - Changes when the plan is revised / 計画の改訂で変わる値
 */
export function PlanApprovalBanner({
  taskId,
  onApproved,
  onOpenApproval,
  planVersion,
}: PlanApprovalBannerProps) {
  const t = useTranslations('workflow');
  const { approvePlan, isApproving, error } = useWorkflowApproval(taskId, onApproved);
  const requirements = usePlanApprovalRequirements(taskId, true, planVersion);
  const { needsOverride } = requirements;
  return (
    <div className="flex items-center justify-between px-4 py-3 bg-amber-50 dark:bg-amber-900/20 border-b border-amber-200 dark:border-amber-800/50">
      <div className="flex items-center gap-2.5">
        <div className="p-1.5 bg-amber-100 dark:bg-amber-800/50 rounded-full">
          <ShieldCheck className="h-4 w-4 text-amber-600 dark:text-amber-400" />
        </div>
        <div>
          <p className="text-sm font-medium text-amber-800 dark:text-amber-200">
            {t('planApprovalRequired')}
          </p>
          <p className="text-xs text-amber-600 dark:text-amber-400">
            {t(needsOverride ? 'schemaApprovalBanner' : 'reviewPlanToApprove')}
          </p>
          {requirements.status === 'error' && (
            <p role="alert" className="mt-0.5 text-xs text-red-600 dark:text-red-400">
              {t('planApprovalModal.schemaGuard.fetchFailed')}
              <button type="button" onClick={requirements.reload} className="ml-2 underline">
                {t('retry')}
              </button>
            </p>
          )}
          {error && (
            <p role="alert" className="mt-0.5 text-xs text-red-600 dark:text-red-400">
              {error}
            </p>
          )}
        </div>
      </div>
      <button
        onClick={() =>
          needsOverride ? onOpenApproval() : void requirements.submitApproval(approvePlan)
        }
        // canApprove is false while the targets are unread; with targets the
        // button only opens the dialog, so it stays enabled.
        disabled={isApproving || (!needsOverride && !requirements.canApprove)}
        className="flex items-center gap-1.5 px-4 py-2 bg-amber-600 hover:bg-amber-700 disabled:opacity-60 text-white text-sm font-medium rounded-lg transition-colors whitespace-nowrap"
      >
        {isApproving ? (
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
        ) : (
          <ShieldCheck className="h-3.5 w-3.5" />
        )}
        {t(needsOverride ? 'openApprovalDialog' : 'approvePlan')}
      </button>
    </div>
  );
}

// NOTE: VerifyDoneBanner (the "検証結果を確認" button) was removed — verification
// now auto-completes the task on success, so the manual prompt was dead UI.

interface NextPhaseButtonProps {
  effectiveStatus: WorkflowStatus;
  workflowMode: WorkflowMode;
  roles: WorkflowRoleConfig[];
  isAdvancing: boolean;
  onAdvance: () => void;
}

/**
 * Action bar for advancing to the next workflow phase.
 *
 * @param effectiveStatus - Current resolved workflow status
 * @param workflowMode - Active workflow mode (determines next role mapping)
 * @param roles - Loaded role configuration from backend
 * @param isAdvancing - Whether an advance operation is currently in flight
 * @param onAdvance - Callback to trigger the next-phase advance / 次フェーズを実行するコールバック
 */
export function NextPhaseButton({
  effectiveStatus,
  workflowMode,
  roles,
  isAdvancing,
  onAdvance,
}: NextPhaseButtonProps) {
  const t = useTranslations('workflow');
  const statusToNextRole = getStatusToNextRole(workflowMode, t);
  const next = statusToNextRole[effectiveStatus];
  if (!next) return null;

  const roleConfig = roles.find((r) => r.role === next.role);
  const NextIcon = next.icon;

  return (
    <div className="flex items-center justify-between px-4 py-2.5 bg-indigo-50 dark:bg-indigo-900/20 border-b border-indigo-100 dark:border-indigo-800/50">
      <div className="flex items-center gap-2 text-sm">
        <NextIcon className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />
        <span className="text-indigo-700 dark:text-indigo-300 font-medium">
          {t('nextPhase', { phase: next.label })}
        </span>
        {roleConfig?.agentConfig && (
          <span className="text-xs text-indigo-500 dark:text-indigo-400 bg-indigo-100 dark:bg-indigo-800/50 px-2 py-0.5 rounded-full">
            {roleConfig.agentConfig.name}
          </span>
        )}
      </div>
      <button
        onClick={onAdvance}
        disabled={isAdvancing || !roleConfig?.agentConfigId}
        className="flex items-center gap-1.5 px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 disabled:cursor-not-allowed text-white text-sm font-medium rounded-lg transition-colors"
      >
        {isAdvancing ? (
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
        ) : (
          <Play className="h-3.5 w-3.5" />
        )}
        {isAdvancing ? t('executing') : t('execute')}
      </button>
    </div>
  );
}

interface AdvanceErrorBannerProps {
  error: string;
  onDismiss: () => void;
}

/**
 * Inline error banner displayed when a phase-advance API call fails.
 *
 * @param error - Error message string to display
 * @param onDismiss - Callback to clear the error / エラーをクリアするコールバック
 */
export function AdvanceErrorBanner({ error, onDismiss }: AdvanceErrorBannerProps) {
  const t = useTranslations('workflow');
  return (
    <div className="bg-red-50 dark:bg-red-900/20 border-b border-red-200 dark:border-red-800 px-4 py-2">
      <div className="flex items-center">
        <AlertCircle className="h-4 w-4 text-red-500 mr-2 shrink-0" />
        <span className="text-sm text-red-700 dark:text-red-300">{error}</span>
        <button onClick={onDismiss} className="ml-auto text-red-400 hover:text-red-600 text-xs">
          {t('close')}
        </button>
      </div>
    </div>
  );
}

interface FetchErrorBannerProps {
  error: string;
  isLoading: boolean;
  onRefetch: () => void;
}

/**
 * Error banner for workflow file fetch failures.
 *
 * @param error - Error message string to display
 * @param isLoading - Whether a retry is currently in progress
 * @param onRefetch - Retry callback / 再取得コールバック
 */
export function FetchErrorBanner({ error, isLoading, onRefetch }: FetchErrorBannerProps) {
  const t = useTranslations('workflow');
  return (
    <div className="bg-red-50 dark:bg-red-900/20 border-b border-red-200 dark:border-red-800 p-3">
      <div className="flex items-center justify-between">
        <div className="flex items-center">
          <AlertCircle className="h-4 w-4 text-red-500 mr-2" />
          <span className="text-sm text-red-700 dark:text-red-300">{error}</span>
        </div>
        <button
          onClick={onRefetch}
          disabled={isLoading}
          aria-label={t('retry')}
          className="text-red-600 dark:text-red-400 hover:text-red-700 disabled:opacity-50"
        >
          <RefreshCw className={`h-4 w-4 ${isLoading ? 'animate-spin' : ''}`} />
        </button>
      </div>
    </div>
  );
}
