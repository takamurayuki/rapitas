/**
 * verify-rounds-question tests
 *
 * The question text, its time-out classification and the pure readers of its answer (task 1953).
 */
import { describe, test, expect } from 'bun:test';
import { renderVerifyRoundsQuestion } from '../../services/workflow/verify-rounds-question';
import { classifyStaleQuestion } from '../../services/workflow/question-timeout/question-timeout-classify';
import {
  readHeldRepair,
  readVerifyRoundsChoice,
} from '../../services/workflow/verify-rounds-answer';

describe('renderVerifyRoundsQuestion', () => {
  test('reason table escapes pipes and empties', () => {
    const text = renderVerifyRoundsQuestion(['a | b\nc', '', '   ', 'd']);
    expect(text).toContain('| 1回目 | a \\| b c |');
    expect(text).toContain('| 2回目 | （理由なし） |');
    expect(text).toContain('| 3回目 | （理由なし） |');
    expect(text).toContain('| 4回目 | d |');
  });
});

describe('reason table backslashes', () => {
  test('a backslash is escaped before the pipe, so the cell cannot be broken out of', () => {
    const text = renderVerifyRoundsQuestion(['C:\\dir\\ | x', 'ends with \\']);
    expect(text).toContain('| 1回目 | C:\\\\dir\\\\ \\| x |');
    expect(text).toContain('| 2回目 | ends with \\\\ |');
  });
});

describe('time-out of the many-rounds question', () => {
  const pause = {
    id: 1,
    cause: 'verify_rounds_question',
    fromStatus: 'in_progress',
    metadata: null,
  };
  const base = { themeAutoRunStopped: false, adoptedCount: 0, overrideHold: false, pause };

  test('time-out classification leaves the many-rounds question adoptable', () => {
    // Reasons quote protected paths on purpose: they must not turn the question into a person-only one.
    const content = renderVerifyRoundsQuestion([
      'rapitas-backend/services/workflow/verify-self-repair.ts の分岐が未確認',
      '.github/workflows/ci.yml が計画に無い',
      'b',
      'c',
    ]);
    const decision = classifyStaleQuestion({ content, ...base });
    expect(decision.action).toBe('adopt');
    if (decision.action === 'adopt') {
      expect(decision.block.questions[0].recommended).toBe('continue');
    }
  });
});

describe('wait before the time-out pass may adopt', () => {
  test('timeout adopts continue after the fast-lane wait, whatever the configured wait', async () => {
    const { questionWaitMs, FAST_LANE_WAIT_MS } =
      await import('../../services/workflow/question-timeout/question-fast-lane');
    const content = renderVerifyRoundsQuestion(['a', 'b', 'c', 'd']);
    expect(FAST_LANE_WAIT_MS).toBe(180_000);
    // Counterexample table: shorter, equal and longer configured waits all give exactly 3 minutes.
    for (const configured of [0, 60_000, 120_000, 179_999, 180_000, 15 * 60_000]) {
      expect(questionWaitMs(content, configured)).toBe(FAST_LANE_WAIT_MS);
    }
  });
});

describe('readers of the answer', () => {
  test('reads exactly one pick of this question', () => {
    expect(readVerifyRoundsChoice([{ questionId: 'verify_rounds', selectedKey: 'continue' }])).toBe(
      'continue',
    );
    expect(readVerifyRoundsChoice([{ questionId: 'verify_rounds', selectedKey: 'stop' }])).toBe(
      'stop',
    );
    expect(readVerifyRoundsChoice([{ questionId: 'other', selectedKey: 'stop' }])).toBeNull();
    expect(readVerifyRoundsChoice([{ questionId: 'verify_rounds', selectedKey: null }])).toBeNull();
    expect(readVerifyRoundsChoice([])).toBeNull();
    expect(readVerifyRoundsChoice(undefined)).toBeNull();
  });

  test('reads the held bounce, or null when it is unreadable', () => {
    expect(
      readHeldRepair({
        heldRepair: { currentStatus: 'in_progress', reason: 'r', verifyContent: 'v' },
      }),
    ).toMatchObject({
      currentStatus: 'in_progress',
      reason: 'r',
      verifyContent: 'v',
    });
    expect(readHeldRepair({ heldRepair: { reason: 1 } })).toBeNull();
    expect(readHeldRepair(null)).toBeNull();
  });
});
