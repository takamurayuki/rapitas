/**
 * executionPollVerifierCompletion
 *
 * What a `completed` verifier row means: the execution being over says nothing
 * about the task, so the state, the closing line and whether to keep polling
 * follow the server's verdict. Not responsible for judging it.
 */

import { type ExecutionStreamState } from './execution-stream-types';
import { type PollRefs } from './execution-poll-shared';
import {
  isPhaseAutoAdvancing,
  isWorkflowTerminal,
  type PollTranslate,
} from './execution-poll-completion';
import {
  isAwaitingCiRun,
  isVerifierRun,
  readVerdict,
  verdictLines,
  verifierRunLine,
  withNewLines,
} from './execution-poll-verify-stages';

/** Consecutive polls with nothing running and nothing proven before giving up. */
export const IDLE_POLL_LIMIT = 30;

const idlePolls = new WeakMap<object, number>();

/** A poll that is not an idle `completed` row breaks the streak. */
export function resetVerifierIdle(refs: PollRefs): void {
  idlePolls.delete(refs.lastExecutionIdRef);
}

/**
 * @param data - Raw status payload of a completed verifier row / 完了行のレスポンス
 * @param refs - Shared mutable refs / 共有可変ref群
 * @param t - Translator scoped to `devMode.executionPolling` / 翻訳関数
 * @returns The state update and whether polling should stop / 更新と停止の要否
 */
export function handleVerifierCompleted(
  data: Record<string, unknown>,
  refs: PollRefs,
  t: PollTranslate,
): { update: (prev: ExecutionStreamState) => ExecutionStreamState; stop: boolean } {
  // A new run, or a restarted poller, starts the streak again.
  if (refs.lastProcessedStatusRef.current !== 'completed') resetVerifierIdle(refs);
  refs.lastProcessedStatusRef.current = 'completed';

  const verdict = readVerdict(data);
  const advancing = isPhaseAutoAdvancing(data);
  const idle = !advancing && verdict.state === 'checking' && !verdict.live && verdict.readable;
  const streak = idle ? (idlePolls.get(refs.lastExecutionIdRef) ?? 0) + 1 : 0;
  idlePolls.set(refs.lastExecutionIdRef, streak);

  // CI wait: nobody is working, so the run reads as over — but a CI repair may
  // still start, so the poller stays on.
  const awaitingCi = isAwaitingCiRun(data);
  const settled = awaitingCi || (!advancing && verdict.state !== 'checking');
  // Giving up leaves the state at running: it is never turned into 完了.
  const status = !settled ? 'running' : verdict.state === 'done' ? 'completed' : 'failed';

  const lines = verdictLines(data);
  if (isWorkflowTerminal(data) && typeof data.prUrl === 'string') {
    const prNumber = typeof data.prNumber === 'number' ? `#${data.prNumber} ` : '';
    lines.push(t('prCreatedLog', { info: `${prNumber}${data.prUrl}` }));
  }

  return {
    stop: (settled && !awaitingCi) || streak >= IDLE_POLL_LIMIT,
    update: (prev) => {
      const logs = withNewLines(prev.logs, lines);
      return {
        ...prev,
        logs,
        isRunning: status === 'running',
        status,
        waitingForInput: false,
        question: undefined,
        sessionMode: 'workflow-verifier',
        // Parents refetch workflow files when the run's standing changes.
        phaseAdvanceMarker: (prev.phaseAdvanceMarker ?? 0) + (logs === prev.logs ? 0 : 1),
      };
    },
  };
}

/**
 * The same reading for the mount-time restore of an execution.
 *
 * @param data - Raw status payload / 生のステータスレスポンス
 * @returns The status to restore and whether the task is still on its way / 復元する状態
 */
export function readRestoredRun(data: Record<string, unknown>): {
  status: unknown;
  isStillAdvancing: boolean;
} {
  const status = data.executionStatus;
  if (status !== 'completed' || isAwaitingCiRun(data)) {
    return { status, isStillAdvancing: false };
  }
  if (isPhaseAutoAdvancing(data)) return { status, isStillAdvancing: true };
  if (!isVerifierRun(data)) return { status, isStillAdvancing: false };
  const { state } = readVerdict(data);
  return {
    status: state === 'stopped' ? 'failed' : status,
    isStillAdvancing: state === 'checking',
  };
}

/**
 * Marks a restored verifier log before the first poll, so its result never reads
 * as 完了 while the verdict is still unread. Only once the result is in: the
 * output cursor is taken from this text.
 *
 * @param data - Raw status payload / 生のステータスレスポンス
 * @param output - Restored output / 復元した出力
 * @returns The output to show / 表示する出力
 */
export function markRestoredOutput(data: Record<string, unknown>, output: string): string {
  if (!isVerifierRun(data) || !/^\[Result:\s*(completed|success)\b/m.test(output)) return output;
  return `${output}\n${verifierRunLine(data.executionId)}\n`;
}
