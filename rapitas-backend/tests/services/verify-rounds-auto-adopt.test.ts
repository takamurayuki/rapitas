/**
 * verify-rounds-auto-adopt tests
 *
 * Task 1953: the no-reply time-out reaches the many-rounds question through the real
 * entry (adoptRecommendedAnswer in question-auto-adopt.ts) and adopts 「続ける」.
 */
import { describe, test, expect, mock } from 'bun:test';

const noopLogger = { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} };
const at = new Date('2026-12-16T00:00:00Z');
let questionContent = '';
const create = mock(() => Promise.resolve({}));
mock.module('../../config/database', () => ({
  prisma: {
    workflowTransition: {
      findFirst: () => Promise.resolve({ id: 9 }),
      create,
    },
    workflowFile: {
      findFirst: () => Promise.resolve({ content: questionContent, updatedAt: at }),
    },
  },
}));
mock.module('../../config/logger', () => ({ createLogger: () => noopLogger, logger: noopLogger }));
mock.module('../../services/communication/notification-service', () => ({
  notifyQuestionAutoAnswered: () => Promise.resolve(),
}));

const { adoptRecommendedAnswer } =
  await import('../../services/workflow/question-timeout/question-auto-adopt');
const { classifyStaleQuestion } =
  await import('../../services/workflow/question-timeout/question-timeout-classify');
const { renderVerifyRoundsQuestion } =
  await import('../../services/workflow/verify-rounds-question');

describe('time-out of the many-rounds question through the adoption entry', () => {
  test('timeout adopts continue', async () => {
    questionContent = renderVerifyRoundsQuestion([
      'rapitas-backend/services/workflow/verify-self-repair.ts が未確認',
      'b',
      'c',
      'd',
    ]);
    const pause = {
      id: 9,
      cause: 'verify_rounds_question',
      fromStatus: 'in_progress',
      metadata: null,
    };
    const decision = classifyStaleQuestion({
      content: questionContent,
      pause,
      themeAutoRunStopped: false,
      adoptedCount: 0,
      overrideHold: false,
    });
    expect(decision.action).toBe('adopt');
    if (decision.action !== 'adopt') return;

    const applyAnswer = mock((..._a: unknown[]) =>
      Promise.resolve({ toStatus: 'plan_approved', kind: 'execution_continuation' }),
    );
    const result = await adoptRecommendedAnswer(
      {
        task: { id: 1953, title: 'T', updatedAt: at },
        pause,
        questionFile: { id: 1, sha256: 'x', content: questionContent, updatedAt: at },
        block: decision.block,
        timeoutMs: 180_000,
        elapsedMinutes: 3,
        dedicated: Boolean(decision.dedicated),
      },
      { applyAnswer, redispatchAfterAnswer: () => Promise.resolve() },
    );

    expect(result).toBe('plan_approved');
    const sent = applyAnswer.mock.calls[0]![0] as {
      selections: unknown;
      actor: string;
      autoAnswer?: unknown;
      timeoutDedicatedAnswer?: unknown;
    };
    expect(sent.actor).toBe('system');
    expect(sent.selections).toEqual([{ questionId: 'verify_rounds', selectedKey: 'continue' }]);
    // An ordinary question: the snapshot path, not the dedicated one.
    expect(sent.autoAnswer).toBeDefined();
    expect(sent.timeoutDedicatedAnswer).toBeUndefined();
  });
});
