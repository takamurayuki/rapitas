import React, { useEffect, useState } from 'react';
import type { Task } from '@/types';
import type { WorkflowStatus } from '@/types';
import WorkflowViewer from '@/components/workflow/WorkflowViewer';
import WorkflowStatusIndicator from '@/components/workflow/WorkflowStatusIndicator';
import type { VerifyReviewState } from '@/components/workflow/viewer/verify-review';
import { GitBranch } from 'lucide-react';
import { Toggle } from '@/components/ui/Toggle';
import { useTranslations } from 'next-intl';
import { API_BASE_URL } from '@/utils/api';
import { Spinner } from '@/components/ui/spinner';
import CriticHistorySection from '@/components/workflow/CriticHistorySection';
import RepairStagnationBanner from '@/components/workflow/RepairStagnationBanner';
import RepairIterationMetricsPanel from '@/components/workflow/RepairIterationMetricsPanel';
import DryRunPanel from '@/components/workflow/DryRunPanel';
import { WorkflowStatusChange } from '@/components/workflow/status-change';
import PhaseBreakdown from '@/feature/tasks/components/detail/PhaseBreakdown';
import { useWorkflowDisabledToggle } from '../hooks/useWorkflowDisabledToggle';
import { useBlockedCauseLabel } from '../hooks/useBlockedCauseLabel';
import { useCriticRejection } from '../hooks/useCriticRejection';
import CriticRejectionBanner from './workflow-section/CriticRejectionBanner';
import CiRepairRoundPanel from './workflow-section/CiRepairRoundPanel';
import ProtectedPrApprovalBanner from './workflow-section/ProtectedPrApprovalBanner';
import WorkflowModeChip from './workflow-section/WorkflowModeChip';

// Statuses where a worktree is likely to exist — DryRunPanel is not shown
// before this (it would just 404). See workflow-handlers-dry-run.ts.
const DRY_RUN_VISIBLE_STATUSES: ReadonlySet<WorkflowStatus> = new Set([
  'plan_approved',
  'in_progress',
  'blocked',
  'verify_done',
  'completed',
]);

export interface TaskWorkflowSectionProps {
  task: Task;
  taskId: number;
  currentWorkflowStatus: WorkflowStatus | null;
  setCurrentWorkflowStatus: (status: WorkflowStatus) => void;
  isWorkflowLoading: boolean;
  workflowError: string | null | undefined;
  onPlanApprovalRequest: () => void;
  onTaskUpdated?: () => void;
  setTask: React.Dispatch<React.SetStateAction<Task | null>>;
}

/**
 * Workflow section component for development theme tasks.
 * Displays workflow status, progress, viewer, and error states.
 */
export default function TaskWorkflowSection({
  task,
  taskId,
  currentWorkflowStatus,
  setCurrentWorkflowStatus,
  isWorkflowLoading,
  workflowError,
  onPlanApprovalRequest,
  onTaskUpdated,
  setTask,
}: TaskWorkflowSectionProps) {
  const t = useTranslations('workflow');

  // task.status (not workflowStatus) is what actually goes 'blocked' — the
  // phase pill above only tracks workflowStatus, which stays at whatever
  // phase it last reached (e.g. 'plan_approved') even while the task itself
  // is blocked. Cast is needed because Status only types 'todo'/'in-progress'/
  // 'done' at the type level, though the backend also sends 'blocked'/'failed'
  // (same pattern as TaskCard.tsx's isRetryable check).
  const isBlocked = (task?.status as string) === 'blocked';

  // Why the task is blocked, including which check stopped it.
  const blockedCause = useBlockedCauseLabel(taskId, isBlocked);
  // Why a freshly saved research.md / plan.md was rolled back.
  const criticRejection = useCriticRejection(taskId, currentWorkflowStatus);

  // Reported by the viewer, which owns the files fetch (task 1688).
  const [verifyReview, setVerifyReview] = useState<VerifyReviewState | null>(null);
  const [postVerify, setPostVerify] = useState<string | null>(null);
  const [hasVerifyStop, setHasVerifyStop] = useState(false);

  // Compute the *effective* auto-approve state by OR-ing the task-level flag
  // with the global UserSettings entries — matches the backend rule in
  // `_handlePlanAutoApprove`. Without this the indicator showed OFF when only
  // the global setting was on.
  const [globalAutoApprove, setGlobalAutoApprove] = useState<{
    autoApprovePlan: boolean;
    autoApproveSubtaskPlan: boolean;
  } | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(`${API_BASE_URL}/settings`);
        if (!res.ok) return;
        const settings = await res.json();
        if (cancelled) return;
        setGlobalAutoApprove({
          autoApprovePlan: !!settings.autoApprovePlan,
          autoApproveSubtaskPlan: !!settings.autoApproveSubtaskPlan,
        });
      } catch {
        // Non-fatal — fall back to task-level only.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const {
    effectiveWorkflowDisabled,
    globallyForced: workflowDisabledGloballyForced,
    isLocked: workflowToggleLocked,
    isToggling: isTogglingWorkflowDisabled,
    toggle: handleToggleWorkflowDisabled,
  } = useWorkflowDisabledToggle(taskId, task, setTask);

  const isSubtask = !!task?.parentId;
  const taskFlag = !!task?.autoApprovePlan;
  const globalFlag = !!globalAutoApprove?.autoApprovePlan;
  const subtaskGlobalFlag = isSubtask && !!globalAutoApprove?.autoApproveSubtaskPlan;
  const effectiveAutoApprove = taskFlag || globalFlag || subtaskGlobalFlag;
  const autoApproveSource: 'task' | 'global' | 'subtask-global' | undefined = taskFlag
    ? 'task'
    : globalFlag
      ? 'global'
      : subtaskGlobalFlag
        ? 'subtask-global'
        : undefined;

  return (
    <div className="bg-white dark:bg-indigo-dark-900 rounded-lg border border-zinc-200 dark:border-zinc-800 mb-6">
      <div className="p-4 border-b border-zinc-100 dark:border-zinc-800">
        <div className="flex items-center justify-between">
          <div className="flex items-center space-x-3">
            <GitBranch className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />
            <h3 className="text-lg font-semibold text-zinc-900 dark:text-zinc-50">{t('title')}</h3>
            <WorkflowStatusIndicator
              status={isBlocked ? 'blocked' : currentWorkflowStatus}
              size="sm"
              workflowMode={task?.workflowMode}
              blockedCause={isBlocked ? blockedCause : undefined}
              verifyReview={verifyReview}
              {...{ postVerify, hasVerifyStop, taskStatus: task?.status }}
            />
            {/* Loading spinner lives on the left so the right chips end flush
                with the card padding (matching the title's left inset). */}
            {isWorkflowLoading && (
              <Spinner size="sm" className="text-zinc-400 dark:text-zinc-400" />
            )}
          </div>
          <div className="flex items-center gap-2">
            <WorkflowStatusChange
              key={taskId}
              taskId={taskId}
              currentStatus={currentWorkflowStatus}
              onChanged={(newStatus) => {
                setCurrentWorkflowStatus(newStatus);
                onTaskUpdated?.();
              }}
            />
            <WorkflowModeChip task={task} />
            <span
              className={`flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium ${
                effectiveAutoApprove
                  ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-400'
                  : 'bg-zinc-100 text-zinc-500 dark:bg-zinc-800 dark:text-zinc-400'
              }`}
              title={
                effectiveAutoApprove
                  ? t('taskWorkflowSection.autoApproveTooltipOn')
                  : t('taskWorkflowSection.autoApproveTooltipOff')
              }
            >
              <span
                className={`inline-block h-1.5 w-1.5 rounded-full ${effectiveAutoApprove ? 'bg-emerald-500' : 'bg-zinc-400'}`}
              />
              {t('taskWorkflowSection.autoApproveBadge', {
                state: effectiveAutoApprove ? 'ON' : 'OFF',
              })}
            </span>
            {/* NOTE: The switch is shown only while it can still be flipped. Once
                the task has left 'todo' (server-enforced lock, see
                handleSetWorkflowDisabled) or the global setting forces it, a
                greyed-out switch on every task only added noise — it was used on
                2 of 411 tasks. When the workflow is off, a muted chip keeps that
                state visible instead. */}
            {workflowToggleLocked || workflowDisabledGloballyForced ? (
              effectiveWorkflowDisabled && (
                <span
                  className="flex shrink-0 items-center rounded-full bg-zinc-100 px-2 py-0.5 text-xs font-medium text-zinc-500 dark:bg-zinc-800 dark:text-zinc-400"
                  title={
                    workflowDisabledGloballyForced
                      ? t('taskWorkflowSection.workflowDisabledToggle.globallyForcedTooltip')
                      : t('taskWorkflowSection.workflowDisabledToggle.onTooltip')
                  }
                >
                  {t('taskWorkflowSection.workflowDisabledToggle.offChip')}
                </span>
              )
            ) : (
              <span
                className="flex shrink-0 items-center gap-1.5"
                title={
                  effectiveWorkflowDisabled
                    ? t('taskWorkflowSection.workflowDisabledToggle.onTooltip')
                    : t('taskWorkflowSection.workflowDisabledToggle.offTooltip')
                }
              >
                {/* One colour in both states: the switch already carries the
                  state, and recolouring the name made the label itself read as
                  a status. */}
                <span className="text-xs font-medium text-zinc-500 dark:text-zinc-400">
                  {t('taskWorkflowSection.workflowDisabledToggle.label')}
                </span>
                {/* Reads as the label says: ON = the workflow RUNS. The underlying
                  flag is `workflowDisabled`, so the switch is its inverse — a
                  switch named ワークフロー that was on while the workflow was off
                  would state the opposite of the truth. Indigo, not amber: with
                  this polarity ON is the ordinary state, not a warning. */}
                <Toggle
                  checked={!effectiveWorkflowDisabled}
                  onChange={handleToggleWorkflowDisabled}
                  disabled={isTogglingWorkflowDisabled}
                  size="sm"
                  color="indigo"
                  srLabel={t('taskWorkflowSection.workflowDisabledToggle.label')}
                />
              </span>
            )}
          </div>
        </div>
      </div>

      <CiRepairRoundPanel key={taskId} taskId={taskId} task={task} onTaskUpdated={onTaskUpdated} />
      <ProtectedPrApprovalBanner key={`pr-approval-${taskId}`} taskId={taskId} />

      <WorkflowViewer
        taskId={taskId}
        workflowStatus={currentWorkflowStatus}
        workflowMode={task?.workflowMode}
        complexityScore={task?.complexityScore}
        workflowModeOverride={task?.workflowModeOverride ?? undefined}
        autoApprovePlan={effectiveAutoApprove}
        autoApprovePlanSource={autoApproveSource}
        onPlanApprovalRequest={onPlanApprovalRequest}
        onStatusChange={(newStatus) => {
          setCurrentWorkflowStatus(newStatus);
          if (onTaskUpdated) onTaskUpdated();
        }}
        onWorkflowModeChange={(mode, isOverride) => {
          if (task) {
            setTask((prev) => {
              if (!prev) return prev;
              return {
                ...prev,
                workflowMode: mode,
                workflowModeOverride: isOverride,
              };
            });
            if (onTaskUpdated) onTaskUpdated();
          }
        }}
        // NOTE: autoApprovePlan is read-only here — the workflow tab only
        // displays the current value. Editing happens via the task settings
        // page so the UX matches the "状態表示だけ" policy.
        showWorkflowMode={true}
        criticRejectionPhase={criticRejection?.phase ?? null}
        workflowDisabled={effectiveWorkflowDisabled}
        onVerifyReviewChange={setVerifyReview}
        {...{ onPostVerifyChange: setPostVerify, onVerifyStopChange: setHasVerifyStop }}
      />

      {criticRejection && <CriticRejectionBanner criticRejection={criticRejection} />}

      {/* フェーズ別実行時間（role × 各回の実働内訳、task #560） */}
      <PhaseBreakdown taskId={taskId} />

      <RepairStagnationBanner taskId={taskId} />
      <RepairIterationMetricsPanel taskId={taskId} />

      {currentWorkflowStatus && DRY_RUN_VISIBLE_STATUSES.has(currentWorkflowStatus) && (
        <DryRunPanel taskId={taskId} />
      )}

      <CriticHistorySection taskId={taskId} />

      {workflowError && (
        <div className="px-4 pb-4">
          <div className="bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-lg p-3">
            <p className="text-sm text-red-700 dark:text-red-300">{workflowError}</p>
          </div>
        </div>
      )}
    </div>
  );
}
