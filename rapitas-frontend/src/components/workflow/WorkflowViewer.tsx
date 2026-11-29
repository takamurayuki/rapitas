'use client';
// WorkflowViewer

import { useEffect, useRef } from 'react';
import { useTranslations } from 'next-intl';
import type { WorkflowStatus } from '@/types';
import { useExecutionStateStore } from '@/stores/execution-state-store';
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
import { parseIntakeQuestions, parseOptionsBlock } from './workflow-question-utils';
import { selectWorkflowTabs } from './workflow-tab-selection';
import { ImplementationTab } from './implementation/ImplementationTab';
import { useImplementationSummary } from './implementation/useImplementationSummary';
import { isSelfVerificationPassedOnCurrentCode } from './implementation/implementation-done';

export interface WorkflowViewerProps {
  taskId: number;
  workflowStatus?: WorkflowStatus | null;
  workflowMode?: WorkflowMode | null;
  complexityScore?: number | null;
  workflowModeOverride?: boolean;
  /** Effective state — already OR'd with global UserSettings by the caller. */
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
}

export default function WorkflowViewer({
  taskId,
  workflowStatus,
  workflowMode = null,
  workflowModeOverride = false,
  onPlanApprovalRequest,
  onStatusChange,
  onWorkflowModeChange,
  autoApprovePlan = false,
  className = '',
  criticRejectionPhase = null,
  workflowDisabled = false,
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

  // Live agent question (published by the execution layer). Rendered in the Q&A
  // tab; the interactive prompt was relocated here from the execution log.
  const liveQuestion = useExecutionStateStore((s) => s.liveQuestions.get(taskId) ?? null);
  // The Q&A tab is only worth showing when a question actually exists — agents
  // ask rarely, so a permanently-empty Q&A tab is noise. Surface it ONLY when
  // there is a live question, a saved question.md, or the workflow is paused
  // awaiting an answer. (Per user request: タブは質問があった際に表示する。)
  // A question is ANSWERABLE only while the workflow is actually paused on it
  // (or an agent is live-asking). Implementation-phase questions
  // (execution_continuation / completion_confirmation) append the answer to
  // question.md and resume WITHOUT archiving the file, so "file exists" alone
  // kept re-rendering the answer form after 再開 (user report 2026-09-13).
  const isAwaitingAnswer = !!liveQuestion || effectiveStatus === 'awaiting_question';
  const hasPendingQuestion = isAwaitingAnswer || !!tabStatus.question;
  const workflowTabs = selectWorkflowTabs(allWorkflowTabs, {
    workflowDisabled,
    hasPendingQuestion,
    tabHasContent: tabStatus,
    effectiveStatus,
    changedFileCount: implementation.summary?.files.items.length ?? 0,
  });

  // Number badged on the Q&A tab: structured `json:options` question count when
  // present, else parsed 質問N count for a legacy intake question.md, else 1 for
  // a live/legacy single question. Lets the user see at a glance how many
  // questions await without opening the tab. Zero once answered — the tab then
  // only holds the Q&A history.
  const parsedQuestionCount = files?.question?.content
    ? (parseOptionsBlock(files.question.content)?.questions.length ??
      parseIntakeQuestions(files.question.content).questions.length)
    : 0;
  const qaBadgeCount = !isAwaitingAnswer
    ? 0
    : liveQuestion
      ? 1
      : parsedQuestionCount > 0
        ? parsedQuestionCount
        : 1;

  // Fallback to first tab if activeTab doesn't exist in current mode
  const validActiveTab = workflowTabs.some((t) => t.id === activeTab)
    ? activeTab
    : (workflowTabs[0]?.id ?? 'research');

  useEffect(() => {
    if (validActiveTab !== activeTab) {
      setActiveTab(validActiveTab);
    }
  }, [validActiveTab, activeTab, setActiveTab]);

  const activeTabConfig = workflowTabs.find((t) => t.id === validActiveTab)!;
  const hasQAtab = workflowTabs.some((t) => t.id === 'question');

  // Auto-switch to the Q&A tab ONCE when a question first appears (live OR a
  // paused intake question.md), so the user notices it without losing manual
  // control afterwards.
  const announcedQuestionRef = useRef(false);
  useEffect(() => {
    if (isAwaitingAnswer && hasQAtab && !announcedQuestionRef.current) {
      announcedQuestionRef.current = true;
      setActiveTab('question');
    }
    if (!isAwaitingAnswer) announcedQuestionRef.current = false;
  }, [isAwaitingAnswer, hasQAtab, setActiveTab]);

  // An intake / spec-clarification question.md is answerable here even
  // though there is no live agent session (the panel was previously
  // live-question-only). When EITHER kind of question panel renders, the
  // question text is already shown in the panel, so the raw question.md
  // file body is NOT re-rendered below (it duplicated the panel).
  // Answer form only while paused on the question; afterwards the
  // (answer-appended) question.md renders as a plain file below.
  const showingIntakeQuestion =
    validActiveTab === 'question' &&
    !liveQuestion &&
    tabStatus.question &&
    effectiveStatus === 'awaiting_question' &&
    !!activeFile?.content;
  const showingQuestionPanel =
    validActiveTab === 'question' && (!!liveQuestion || showingIntakeQuestion);

  // Show the approval banner/button during plan_created — UNLESS auto-approve is
  // effective, in which case the plan is approved automatically and no manual
  // approval prompt should appear.
  const isPlanAwaitingApproval =
    tabStatus.plan &&
    effectiveStatus === 'plan_created' &&
    !!onPlanApprovalRequest &&
    !autoApprovePlan;

  // Approval button within plan tab
  const showApprovalButton = activeTab === 'plan' && isPlanAwaitingApproval;

  return (
    <div className={className}>
      {/* NOTE: The workflow file path (e.g. tasks/1/17) is intentionally not
          shown — it is an internal reference only. workflowPath is still
          provided by useWorkflowViewer for internal use. */}

      {/* Approval pending banner (always shown during plan_created) */}
      {isPlanAwaitingApproval && onPlanApprovalRequest && (
        <PlanApprovalBanner
          onNavigateToPlan={() => setActiveTab('plan')}
          onPlanApprovalRequest={onPlanApprovalRequest}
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
