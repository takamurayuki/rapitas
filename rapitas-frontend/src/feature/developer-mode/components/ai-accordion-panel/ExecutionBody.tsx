'use client';
// ExecutionBody

import type { ExecutionLogStatus } from '../ExecutionLogViewer';
import { SubtaskLogTabs } from '../SubtaskLogTabs';
import { PhaseTimeline } from '../phase-timeline';
import { ExecutionErrorCard } from '../phase-timeline/ExecutionErrorCard';
import { DeviationTimeline } from '../deviation-timeline';
import type { Task } from '@/types';
import type { ParallelExecutionStatus } from '@/feature/tasks/components/status/SubtaskExecutionStatus';
import { IdleExecutionForm } from './idle-execution-form';
import { AgentQuestionCard } from './agent-question-card';

export type ExecutionBodyProps = {
  /** Task ID — feeds the phase timeline's `GET /workflow/tasks/:taskId/phase-timeline` fetch. */
  taskId: number;
  isRunning: boolean;
  isCompleted: boolean;
  isCancelled: boolean;
  isFailed: boolean | string | null | undefined;
  isInterrupted: boolean | string | null | undefined;
  isExecuting: boolean;
  // Logs
  logs: string[];
  showLogs: boolean;
  logViewerStatus: ExecutionLogStatus;
  isSseConnected: boolean;
  executionError: string | null;
  pollingSessionMode?: string | null;
  // Question
  hasQuestion: boolean;
  question: string;
  questionDetails?: {
    options?: Array<{ label: string; description?: string }>;
    headers?: string[];
    multiSelect?: boolean;
    questions?: Array<{
      header?: string;
      question: string;
      options?: Array<{ label: string; description?: string }>;
      multiSelect?: boolean;
    }>;
  } | null;
  userResponse: string;
  isSendingResponse: boolean;
  onSetUserResponse: (v: string) => void;
  onSendResponse: () => Promise<void>;
  // Subtask logs
  subtasks?: Task[];
  subtaskLogs?: Map<number, { logs: Array<{ timestamp: string; message: string; level: string }> }>;
  parallelSessionId?: string | null;
  hasSubtasks: boolean;
  getSubtaskStatus?: (subtaskId: number) => ParallelExecutionStatus | undefined;
  onRefreshSubtaskLogs?: (taskId?: number) => void;
  // Initial form
  optimizedPrompt?: string | null;
  branchName: string;
  baseBranch: string;
  baseBranches: string[];
  isGeneratingBranchName: boolean;
  onSetBranchName: (v: string) => void;
  onSetBaseBranch: (v: string) => void;
  onGenerateBranchName: () => Promise<void>;
};

/**
 * Renders the appropriate execution body based on current status.
 * The parent (ExecutionSection) is responsible for mounting this inside the expanded panel.
 *
 * @param props - Derived state and handlers from useExecutionManager.
 */
export function ExecutionBody({
  taskId,
  isRunning,
  isCompleted,
  isCancelled,
  isFailed,
  isInterrupted,
  isExecuting,
  logs,
  showLogs,
  logViewerStatus: _logViewerStatus,
  isSseConnected: _isSseConnected,
  executionError,
  pollingSessionMode: _pollingSessionMode,
  hasQuestion,
  question,
  questionDetails,
  userResponse,
  isSendingResponse,
  onSetUserResponse,
  onSendResponse,
  subtasks,
  subtaskLogs,
  parallelSessionId,
  hasSubtasks,
  getSubtaskStatus,
  onRefreshSubtaskLogs,
  optimizedPrompt,
  branchName,
  baseBranch,
  baseBranches,
  isGeneratingBranchName: _isGeneratingBranchName,
  onSetBranchName,
  onSetBaseBranch,
  onGenerateBranchName: _onGenerateBranchName,
}: ExecutionBodyProps) {
  const hasSubtaskLogs = !!(hasSubtasks && subtaskLogs && parallelSessionId);

  // Running state
  if (isRunning) {
    return (
      <div className="space-y-2">
        {hasQuestion && (
          <AgentQuestionCard
            question={question}
            questionDetails={questionDetails}
            userResponse={userResponse}
            isSendingResponse={isSendingResponse}
            onSetUserResponse={onSetUserResponse}
            onSendResponse={onSendResponse}
          />
        )}
        <div id="execution-logs">
          {hasSubtaskLogs ? (
            <SubtaskLogTabs
              subtasks={subtasks || []}
              getSubtaskStatus={getSubtaskStatus}
              subtaskLogs={subtaskLogs!}
              isRunning={isRunning}
              onRefreshLogs={onRefreshSubtaskLogs}
              maxHeight={300}
            />
          ) : (
            <PhaseTimeline taskId={taskId} isRunning={isRunning} liveLogs={logs} />
          )}
        </div>
      </div>
    );
  }

  // Completed state — status card removed, shown in ExecutionSection header badge
  if (isCompleted) {
    return (
      <div className="space-y-2">
        {hasSubtaskLogs ? (
          <SubtaskLogTabs
            subtasks={subtasks || []}
            getSubtaskStatus={getSubtaskStatus}
            subtaskLogs={subtaskLogs!}
            isRunning={false}
            onRefreshLogs={onRefreshSubtaskLogs}
            maxHeight={300}
          />
        ) : showLogs ? (
          <PhaseTimeline taskId={taskId} isRunning={false} liveLogs={logs} />
        ) : null}
        {showLogs && <DeviationTimeline taskId={taskId} />}
      </div>
    );
  }

  // Cancelled state — status shown in header badge
  if (isCancelled) {
    return showLogs ? <PhaseTimeline taskId={taskId} isRunning={false} liveLogs={logs} /> : null;
  }

  // Interrupted state — status shown in header badge
  if (isInterrupted) {
    return showLogs ? <PhaseTimeline taskId={taskId} isRunning={false} liveLogs={logs} /> : null;
  }

  // Failed state — the error is shown as a card inside the execution log (2026-12-07).
  if (isFailed) {
    const error = typeof executionError === 'string' && executionError ? executionError : null;
    if (!showLogs) return error ? <ExecutionErrorCard message={error} /> : null;
    return <PhaseTimeline taskId={taskId} isRunning={false} liveLogs={logs} errorMessage={error} />;
  }

  // Saved workflow phases can exist even without a current execution.
  return (
    <div className="space-y-2">
      {showLogs && <PhaseTimeline taskId={taskId} isRunning={false} liveLogs={logs} />}
      <IdleExecutionForm
        optimizedPrompt={optimizedPrompt}
        branchName={branchName}
        baseBranch={baseBranch}
        baseBranches={baseBranches}
        onSetBranchName={onSetBranchName}
        onSetBaseBranch={onSetBaseBranch}
      />
    </div>
  );
}
