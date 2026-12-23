'use client';
// WorkflowViewer

import { useEffect } from 'react';
import { useTranslations } from 'next-intl';
import type { WorkflowStatus } from '@/types';
import { type WorkflowMode } from './CompactWorkflowSelector';
import { useWorkflowViewer } from './useWorkflowViewer';
import { getWorkflowTabs } from './workflow-viewer-utils';
import {
  PlanApprovalBanner,
  NextPhaseButton,
  AdvanceErrorBanner,
  FetchErrorBanner,
} from './WorkflowBanners';
import { WorkflowTabBar } from './WorkflowTabBar';
import { WorkflowFileContent } from './WorkflowFileContent';
import { WorkflowQuestionContent } from './viewer/WorkflowQuestionContent';
import { useWorkflowQuestionTab } from './viewer/useWorkflowQuestionTab';
import type { VerifyReviewState, VerifyStopState } from './viewer/verify-review';
import { ImplementationTab } from './implementation/ImplementationTab';
import { useImplementationSummary } from './implementation/useImplementationSummary';
import { isSelfVerificationPassedOnCurrentCode } from './implementation/implementation-done';

export interface WorkflowViewerProps {
  taskId: number;
  workflowStatus?: WorkflowStatus | null;
  workflowMode?: WorkflowMode | null;
  complexityScore?: number | null;
  workflowModeOverride?: boolean;
  /**
   * Effective state — already OR'd with global UserSettings by the caller.
   * No longer hides the approve action (see isPlanAwaitingApproval).
   */
  autoApprovePlan?: boolean;
  /** Where the effective ON state originates. Optional informational hint. */
  autoApprovePlanSource?: 'task' | 'global' | 'subtask-global';
  onPlanApprovalRequest?: () => void;
  onStatusChange?: (newStatus: WorkflowStatus) => void;
  onWorkflowModeChange?: (mode: WorkflowMode, isOverride: boolean) => void;
  showWorkflowMode?: boolean;
  className?: string;
  /**
   * Set when the phase-critic gate just archived research.md/plan.md and
   * rolled the status back a step (see TaskWorkflowSection's criticRejection
   * state). Lets the tab bar and empty-state read "regenerating" instead of
   * "not produced yet" for the affected tab, so the file's disappearance
   * doesn't look like data loss.
   */
  criticRejectionPhase?: 'research' | 'plan' | null;
  /**
   * Effective "skip the multi-phase workflow" state (task-level OR global —
   * see TaskWorkflowSection's effectiveWorkflowDisabled). The single-run agent
   * never produces research.md/plan.md/question.md in this mode (see
   * instruction-builder.ts's workflowDisabled branch), so those tabs are
   * hidden rather than showing a permanently-empty state.
   */
  workflowDisabled?: boolean;
  /** Reports the review state so the section header can word its badge. */
  onVerifyReviewChange?: (review: VerifyReviewState | null) => void;
  /** Reports the coarse post-verify state of the same response (for the header badge). */
  onPostVerifyChange?: (postVerify: string | null) => void;
  /** Reports whether a stopped post-verify step shows its notice (the badge then stays quiet). */
  onVerifyStopChange?: (stop: VerifyStopState | null) => void;
}

export default function WorkflowViewer({
  taskId,
  workflowStatus,
  workflowMode = null,
  workflowModeOverride = false,
  onPlanApprovalRequest,
  onStatusChange,
  onWorkflowModeChange,
  className = '',
  criticRejectionPhase = null,
  workflowDisabled = false,
  onVerifyReviewChange,
  onPostVerifyChange,
  onVerifyStopChange,
}: WorkflowViewerProps) {
  const {
    activeTab,
    setActiveTab,
    files,
    isLoading,
    error,
    refetch,
    effectiveStatus,
    applyResolvedQuestionStatus,
    isAdvancing,
    advanceError,
    setAdvanceError,
    roles,
    isPolling,
    activeFile,
    tabStatus,
    handleAdvance,
    verifyReview = null,
    verifyStop = null,
    postVerify = null,
  } = useWorkflowViewer({
    taskId,
    workflowStatus,
    workflowMode,
    onStatusChange,
    onWorkflowModeChange,
    workflowModeOverride,
  });

  // Read here, not inside the tab: whether the tab shows depends on it.
  const implementation = useImplementationSummary(taskId, effectiveStatus);
  const handleRefetch = () => {
    refetch();
    void implementation.refetch();
  };

  const resolvedMode = workflowMode || 'comprehensive';
  const tWorkflow = useTranslations('workflow');
  const allWorkflowTabs = getWorkflowTabs(resolvedMode, tWorkflow);

  const {
    liveQuestion,
    workflowTabs,
    qaBadgeCount,
    validActiveTab,
    activeTabConfig,
    showingIntakeQuestion,
    showingQuestionPanel,
  } = useWorkflowQuestionTab({
    taskId,
    allWorkflowTabs,
    workflowDisabled,
    effectiveStatus,
    changedFileCount: implementation.summary?.files.items.length ?? 0,
    implementerRan: implementation.summary?.implementerRan,
    hasConflictWork: !!implementation.summary?.conflict?.commits.length,
    files,
    tabStatus,
    activeTab,
    setActiveTab,
    activeFile,
  });

  useEffect(() => {
    onVerifyReviewChange?.(verifyReview);
  }, [verifyReview, onVerifyReviewChange]);

  useEffect(() => {
    onPostVerifyChange?.(postVerify);
  }, [postVerify, onPostVerifyChange]);

  useEffect(() => {
    onVerifyStopChange?.(verifyStop ?? null);
  }, [verifyStop, onVerifyStopChange]);

  // NOTE: Shown even with auto-approve on. An auto-approved plan leaves
  // plan_created at once, so a plan still here was held for a person (protected
  // glob, schema change, broad declaration…) — hiding the button left task 1791
  // with no way to approve it (2026-12-05).
  const isPlanAwaitingApproval =
    tabStatus.plan && effectiveStatus === 'plan_created' && !!onPlanApprovalRequest;

  // Approval button within plan tab
  const showApprovalButton = activeTab === 'plan' && isPlanAwaitingApproval;

  return (
    <div className={className}>
      {/* NOTE: The workflow file path (e.g. tasks/1/17) is intentionally not
          shown — it is an internal reference only. workflowPath is still
          provided by useWorkflowViewer for internal use. */}

      {/* Approval pending banner (always shown during plan_created) */}
      {isPlanAwaitingApproval && (
        <PlanApprovalBanner
          taskId={taskId}
          planVersion={files?.plan?.lastModified}
          onOpenApproval={onPlanApprovalRequest}
          onApproved={(newStatus) => {
            onStatusChange?.(newStatus as WorkflowStatus);
            void refetch();
          }}
        />
      )}

      {/* NOTE: Both the "検証結果を確認" banner and the in-content "実装完了"
          fallback were removed. Verification auto-completes the task on success
          (verify handler in workflow-handlers-files.ts); on failure it is flagged
          for re-verification. Force-completing a verify_done task bypassed the
          completion/verification gate and skipped commit/PR, so it is gone. */}

      {/* Next phase execution button */}
      {effectiveStatus &&
        effectiveStatus !== 'completed' &&
        effectiveStatus !== 'plan_created' &&
        !isPolling && (
          <NextPhaseButton
            effectiveStatus={effectiveStatus}
            workflowMode={resolvedMode as WorkflowMode}
            roles={roles}
            isAdvancing={isAdvancing}
            onAdvance={handleAdvance}
          />
        )}

      {/* Execution error display */}
      {advanceError && (
        <AdvanceErrorBanner error={advanceError} onDismiss={() => setAdvanceError(null)} />
      )}

      {/* Fetch error display */}
      {error && <FetchErrorBanner error={error} isLoading={isLoading} onRefetch={refetch} />}

      {/* NOTE: The post-verify stop is not worded here: the card shows its status only in
          the pill beside the title, whose tooltip carries it (user request, 2026-12-17). */}

      {/* Tab header */}
      <WorkflowTabBar
        tabs={workflowTabs}
        activeTab={validActiveTab}
        tabStatus={tabStatus}
        effectiveStatus={effectiveStatus}
        questionCount={qaBadgeCount}
        onTabChange={setActiveTab}
        lastModified={activeFile?.exists ? activeFile.lastModified : undefined}
        onRefetch={handleRefetch}
        isRefetching={isLoading || implementation.isLoading}
        regeneratingTab={criticRejectionPhase}
        taskId={taskId}
        implementationVerified={isSelfVerificationPassedOnCurrentCode(
          implementation.summary?.verification,
        )}
        verifyReview={verifyReview}
        postVerify={postVerify}
      />

      {/* Content area */}
      <div className="p-5">
        <WorkflowQuestionContent
          taskId={taskId}
          liveQuestion={validActiveTab === 'question' ? liveQuestion : null}
          intakeContent={showingIntakeQuestion ? (activeFile?.content ?? '') : null}
          applyResolvedQuestionStatus={applyResolvedQuestionStatus}
          onStatusChange={onStatusChange}
          refetch={refetch}
          setAdvanceError={setAdvanceError}
        />
        {validActiveTab === 'implement' && (
          <ImplementationTab
            taskId={taskId}
            summary={implementation.summary}
            error={implementation.error}
            isLoading={implementation.isLoading}
          />
        )}
        {validActiveTab !== 'implement' && !showingQuestionPanel && (
          <WorkflowFileContent
            isLoading={isLoading}
            activeFile={activeFile}
            activeTabConfig={activeTabConfig ?? workflowTabs[0]}
            showApprovalButton={!!showApprovalButton}
            onPlanApprovalRequest={onPlanApprovalRequest}
            isRegenerating={criticRejectionPhase === validActiveTab}
          />
        )}
      </div>
    </div>
  );
}
