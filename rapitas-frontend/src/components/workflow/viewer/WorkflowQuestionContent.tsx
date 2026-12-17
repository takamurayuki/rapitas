'use client';
// WorkflowQuestionContent

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import type { WorkflowStatus } from '@/types';
import { API_BASE_URL } from '@/utils/api';
import { useExecutionStateStore } from '@/stores/execution-state-store';
import { WorkflowQuestionPanel } from '../WorkflowQuestionPanel';
import { IntakeQuestionFlow } from '../IntakeQuestionFlow';
import { StructuredQuestionFlow } from '../StructuredQuestionFlow';
import { ScreenMockChooser } from '../ScreenMockChooser';
import { ScreenMockResultCheck } from '../ScreenMockResultCheck';
import { parseScreenResult } from '../screen-mock-result-payload';
import type { MockComment } from '../screen-mock-frame-answer';
import { MarkdownView } from '../../markdown/MarkdownView';
import {
  hasScreenMocksBlock,
  parseScreenMocks,
  stripScreenMocksBlock,
} from '../screen-mock-payload';
import {
  splitIntakeQuestion,
  parseIntakeQuestions,
  parseOptionsBlock,
  stripOptionsBlock,
  type StructuredSelection,
} from '../workflow-question-utils';

type LiveQuestion = React.ComponentProps<typeof WorkflowQuestionPanel>['question'];

interface WorkflowQuestionContentProps {
  taskId: number;
  /** Live agent question to show now, or null. */
  liveQuestion: LiveQuestion | null;
  /** question.md content to answer now, or null when no form should show. */
  intakeContent: string | null;
  applyResolvedQuestionStatus: (toStatus: WorkflowStatus) => void;
  onStatusChange?: (newStatus: WorkflowStatus) => void;
  refetch: () => void;
  setAdvanceError: (error: string | null) => void;
}

/**
 * Question panels of the Q&A tab and the answer submission.
 *
 * Stays mounted on every tab (rendering nothing) so an in-flight submission
 * keeps its `submitting` state across tab switches.
 */
export function WorkflowQuestionContent({
  taskId,
  liveQuestion,
  intakeContent,
  applyResolvedQuestionStatus,
  onStatusChange,
  refetch,
  setAdvanceError,
}: WorkflowQuestionContentProps) {
  const tWorkflow = useTranslations('workflow');
  const markQuestionAnswered = useExecutionStateStore((s) => s.markQuestionAnswered);
  const [submittingAnswer, setSubmittingAnswer] = useState(false);
  // Why the last result-check send failed; the check shows it beside the kept text (B6).
  const [resultError, setResultError] = useState<string | null>(null);

  /** POST the answer to the agent, then optimistically clear the live question. */
  const handleAnswerQuestion = async (answer: string) => {
    setSubmittingAnswer(true);
    try {
      const res = await fetch(`${API_BASE_URL}/tasks/${taskId}/agent-respond`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ response: answer }),
      });
      if (res.ok) markQuestionAnswered(taskId);
    } catch {
      /* leave the question visible so the user can retry */
    } finally {
      setSubmittingAnswer(false);
    }
  };

  /**
   * POST an answer to a workflow QUESTION FILE (the intake gate's question.md,
   * or any other kind-based pause — see workflow-handlers-resume-dispatch.ts).
   * The backend resolves the recorded kind (spec_change/execution_continuation/
   * completion_confirmation) and returns the confirmed `toStatus` it applied;
   * this is read and applied immediately (task 902 AC3) via
   * `applyResolvedQuestionStatus` (pins `effectiveStatus`, sidestepping any
   * stale `workflowStatus` prop) and `onStatusChange` (propagates the same
   * value to the parent so the prop itself catches up), alongside the normal
   * `refetch()` so the resolved question.md (archived only for spec_change)
   * disappears. `selections` is the optional audit payload from a structured
   * `json:options` question (see StructuredQuestionFlow) — omitted for legacy
   * intake/free-text answers, which existing callers pass as a single string.
   * Resolves to null on success, or the message shown when the send failed.
   */
  const handleAnswerIntakeQuestion = async (
    answer: string,
    selections?: StructuredSelection[],
    comments?: MockComment[],
  ): Promise<string | null> => {
    setSubmittingAnswer(true);
    try {
      const res = await fetch(`${API_BASE_URL}/workflow/tasks/${taskId}/answer-question`, {
        method: 'POST',
        // A spec answer is a decision only a person may make: the backend
        // rejects this call without the source header so an agent cannot answer
        // its own question through a shell curl (task 662).
        headers: { 'Content-Type': 'application/json', 'X-Rapitas-Source': 'ui' },
        // NOTE: `comments` is its own item, sent only when there are some, so an answer
        // without comments is byte-for-byte what it was before (#1965).
        body: JSON.stringify({
          answer,
          ...(selections ? { selections } : {}),
          ...(comments && comments.length > 0 ? { comments } : {}),
        }),
      });
      const data = (await res.json().catch(() => null)) as {
        toStatus?: WorkflowStatus;
        error?: string;
      } | null;
      // A rejected answer (409 task_stopping, 400, …) is a response, not a
      // thrown error: without this branch the call failed in total silence —
      // no message, no status change — and the question just sat there (#944).
      if (!res.ok) {
        const message = data?.error || tWorkflow('viewer.advanceFailed');
        setAdvanceError(message);
        return message;
      }
      if (data?.toStatus) {
        applyResolvedQuestionStatus(data.toStatus);
        onStatusChange?.(data.toStatus);
      }
      refetch();
      return null;
    } catch {
      // Leave the question visible so the user can retry — but say so.
      const message = tWorkflow('viewer.advanceFailed');
      setAdvanceError(message);
      return message;
    } finally {
      setSubmittingAnswer(false);
    }
  };

  const renderIntake = (content: string) => {
    // A screen-mock question (#1913) gets the three-mock chooser. A block that
    // cannot be read is NOT handed to the generic flow: the chooser shows why
    // nothing can be chosen, so no default mock is ever picked.
    if (hasScreenMocksBlock(content)) {
      const parsed = parseScreenMocks(content);
      const prose = stripScreenMocksBlock(stripOptionsBlock(content));
      return (
        <div className="mb-4 flex flex-col gap-3">
          {prose && (
            <div data-testid="screen-mock-body">
              <MarkdownView content={prose} />
            </div>
          )}
          <ScreenMockChooser
            questionId={parsed.ok ? parsed.payload.questionId : ''}
            mocks={parsed.ok ? parsed.payload.mocks : []}
            blockedReason={parsed.ok ? undefined : parsed.reason}
            submitting={submittingAnswer}
            onSubmit={handleAnswerIntakeQuestion}
            single={parsed.ok ? parsed.payload.single : false}
            priorComments={parsed.ok ? parsed.payload.priorComments : []}
          />
        </div>
      );
    }
    // The result check (#1978) carries `json:options` too, so it is told apart BEFORE the generic
    // flow below (which would hide the reason field). An unreadable block stops here as well.
    const result = parseScreenResult(content);
    if (result) {
      return (
        <div className="mb-4 flex flex-col gap-3">
          {result.rest && (
            <div data-testid="screen-result-body">
              <MarkdownView content={result.rest} />
            </div>
          )}
          <ScreenMockResultCheck
            view={result.ok ? result.view : null}
            blockedReason={result.ok ? undefined : result.reason}
            submitting={submittingAnswer}
            error={resultError}
            onSubmit={async (answer, selections) => {
              setResultError(null);
              setResultError(await handleAnswerIntakeQuestion(answer, selections));
            }}
          />
        </div>
      );
    }
    // Machine-readable `json:options` questions take priority — see
    // plan.md's "パーサのフォールバック契約". Only a successfully
    // parsed, non-empty block short-circuits to the new UI; a
    // missing or malformed block falls through to the legacy chain
    // below so a bad agent output never blanks the Q&A tab.
    const structuredBlock = parseOptionsBlock(content);
    if (structuredBlock) {
      return (
        <div className="mb-4">
          <StructuredQuestionFlow
            questions={structuredBlock.questions}
            submitting={submittingAnswer}
            onSubmitAll={handleAnswerIntakeQuestion}
            // Prose context (headings/tables) around the options
            // block would otherwise be dropped entirely.
            body={stripOptionsBlock(content)}
          />
        </div>
      );
    }
    // 1問1答: parse the `## 質問N` blocks and present them one at a
    // time. Legacy single-question files (no 質問 blocks) fall back to
    // the single panel with its `### 選択肢`.
    const { intro, questions } = parseIntakeQuestions(content);
    if (questions.length > 0) {
      return (
        <div className="mb-4">
          <IntakeQuestionFlow
            intro={intro}
            questions={questions}
            submitting={submittingAnswer}
            onSubmitAll={handleAnswerIntakeQuestion}
          />
        </div>
      );
    }
    const { text, options } = splitIntakeQuestion(content);
    return (
      <div className="mb-4">
        <WorkflowQuestionPanel
          question={{ taskId, text, options }}
          submitting={submittingAnswer}
          onAnswer={handleAnswerIntakeQuestion}
          freeTextOnly={options.length === 0}
        />
      </div>
    );
  };

  return (
    <>
      {liveQuestion && (
        <div className="mb-4">
          <WorkflowQuestionPanel
            question={liveQuestion}
            submitting={submittingAnswer}
            onAnswer={handleAnswerQuestion}
          />
        </div>
      )}
      {intakeContent !== null && renderIntake(intakeContent)}
    </>
  );
}
