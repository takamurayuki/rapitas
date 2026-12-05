'use client';
/**
 * useWorkflowQuestionTab
 *
 * Derives which tabs the viewer shows, which one is valid and how the Q&A tab
 * presents a question. Renders nothing and fetches nothing.
 */
import { useEffect, useRef } from 'react';
import type { WorkflowFile, WorkflowStatus } from '@/types';
import { useExecutionStateStore } from '@/stores/execution-state-store';
import type { WorkflowFilesData } from '@/hooks/workflow/useWorkflowFiles';
import type { WorkflowTab, WorkflowTabId } from '../workflow-viewer-utils';
import { parseIntakeQuestions, parseOptionsBlock } from '../workflow-question-utils';
import { selectWorkflowTabs } from '../workflow-tab-selection';

interface WorkflowQuestionTabInput {
  taskId: number;
  allWorkflowTabs: WorkflowTab[];
  workflowDisabled: boolean;
  effectiveStatus: WorkflowStatus | null;
  changedFileCount: number;
  implementerRan?: boolean | null;
  hasConflictWork: boolean;
  files: WorkflowFilesData | null;
  tabStatus: { research: boolean; question: boolean; plan: boolean; verify: boolean };
  activeTab: WorkflowTabId;
  setActiveTab: (tab: WorkflowTabId) => void;
  activeFile: WorkflowFile | null;
}

/**
 * @param input - Viewer state the Q&A presentation depends on / Q&A表示の入力
 * @returns Visible tabs and question-panel flags / 表示タブと質問パネルの状態
 */
export function useWorkflowQuestionTab({
  taskId,
  allWorkflowTabs,
  workflowDisabled,
  effectiveStatus,
  changedFileCount,
  implementerRan,
  hasConflictWork,
  files,
  tabStatus,
  activeTab,
  setActiveTab,
  activeFile,
}: WorkflowQuestionTabInput) {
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
    changedFileCount,
    implementerRan,
    hasConflictWork,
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

  return {
    liveQuestion,
    workflowTabs,
    qaBadgeCount,
    validActiveTab,
    activeTabConfig,
    showingIntakeQuestion,
    showingQuestionPanel,
  };
}
