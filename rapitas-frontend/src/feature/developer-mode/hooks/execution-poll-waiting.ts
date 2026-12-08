/**
 * executionPollWaiting
 *
 * Handles a poll result that is waiting for the user's input. Not responsible
 * for sending the answer.
 */

import type { ExecutionStreamState, QuestionTimeoutInfo } from './execution-stream-types';
import { logger, type PollRefs } from './execution-poll-shared';

/**
 * @param data - Raw status payload / 生のステータスレスポンス
 * @param refs - Shared mutable refs / 共有可変ref群
 * @returns State updater, or null to skip this result / stateアップデータまたはnull
 */
export function handleWaitingForInput(
  data: Record<string, unknown>,
  refs: PollRefs,
): ((prev: ExecutionStreamState) => ExecutionStreamState) | null {
  if (refs.lastProcessedStatusRef.current === 'cancelled') return null;

  // NOTE: Ignore waiting_for_input during grace period after answer submission
  const currentQuestion = (data.question as string) || '';
  const isInGracePeriod = Date.now() < refs.responseGraceUntilRef.current;
  if (
    isInGracePeriod &&
    (refs.lastProcessedStatusRef.current === 'responding' ||
      refs.lastProcessedStatusRef.current === 'running')
  ) {
    if (!currentQuestion || refs.clearedQuestionRef.current === currentQuestion) {
      logger.debug('Ignoring stale waiting_for_input during grace period');
      return null;
    }
    logger.debug('New question detected during grace period, allowing through');
  }

  const isNewQuestion =
    refs.lastProcessedStatusRef.current !== 'waiting_for_input' ||
    refs.lastProcessedQuestionRef.current !== currentQuestion;

  const timeoutInfo: QuestionTimeoutInfo | undefined = data.questionTimeout
    ? {
        remainingSeconds: (data.questionTimeout as { remainingSeconds: number }).remainingSeconds,
        deadline: (data.questionTimeout as { deadline: string }).deadline,
        totalSeconds: (data.questionTimeout as { totalSeconds: number }).totalSeconds,
      }
    : undefined;

  if (isNewQuestion) {
    logger.debug(
      'Waiting for input:',
      currentQuestion,
      'questionType:',
      data.questionType,
      'timeout:',
      timeoutInfo,
    );
    refs.lastProcessedStatusRef.current = 'waiting_for_input';
    refs.lastProcessedQuestionRef.current = currentQuestion;
    refs.responseGraceUntilRef.current = 0;
    refs.clearedQuestionRef.current = null;
  }

  return (prev) => ({
    ...prev,
    isRunning: true,
    status: 'waiting_for_input',
    waitingForInput: true,
    question: currentQuestion,
    // NOTE: questionType uses API value only (pattern_match fallback removed)
    questionType: data.questionType === 'tool_call' ? 'tool_call' : 'none',
    questionTimeout: timeoutInfo,
    questionDetails: (data.questionDetails as ExecutionStreamState['questionDetails']) || null,
  });
}
