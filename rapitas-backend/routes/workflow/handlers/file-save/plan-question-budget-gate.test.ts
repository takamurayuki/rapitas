/**
 * plan-question-budget-gate tests
 *
 * An exhausted agent question budget adopts the recommended option when it is
 * safe to, and still blocks when it is not.
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';
import type { ParsedQuestionBlock } from '../../../../services/workflow/question-options-parser';

let budget: {
  allowed: boolean;
  count: number;
  limit: number;
  operatorCount: number;
  operatorLimit: number;
  exhausted?: 'agent' | 'operator';
  unreadable?: boolean;
} = { allowed: true, count: 0, limit: 3, operatorCount: 0, operatorLimit: 3 };
const mockBlock = mock(() => Promise.resolve());
mock.module('../../../../services/workflow/workflow-plan-question-guard', () => ({
  checkPlanQuestionBudget: () => Promise.resolve(budget),
  blockPlanQuestionOverBudget: mockBlock,
}));
const mockRecordTransition = mock(() => Promise.resolve());
mock.module('../../../../services/workflow/transition-recorder', () => ({
  recordTransition: mockRecordTransition,
}));

const { enforcePlanQuestionBudget } = await import('./plan-question-budget-gate');

function block(option: Record<string, unknown> = {}): ParsedQuestionBlock {
  return {
    kind: 'execution_continuation',
    questions: [
      {
        id: 'Q1',
        summary: 'INVALID_DRILL_SESSION を ErrorCode に足すか',
        options: [
          { key: 'A', label: 'errors.ts に 1 行足す', ...option },
          { key: 'B', label: '既存コードを流用する' },
        ],
        freeTextRequired: false,
        freeTextReason: null,
        recommended: 'A',
        recommendedReason: '応答仕様どおりになる',
      },
    ],
  };
}

const exhaustedAgent = () => {
  budget = {
    allowed: false,
    count: 3,
    limit: 3,
    operatorCount: 0,
    operatorLimit: 3,
    exhausted: 'agent',
  };
};

beforeEach(() => {
  budget = { allowed: true, count: 0, limit: 3, operatorCount: 0, operatorLimit: 3 };
  mockBlock.mockClear();
  mockRecordTransition.mockClear();
});

// 2026-11-23: TempoRaid task 1347 asked a 4th plan-phase question (whether to
// add one ErrorCode value). The cap blocked the task, the blocked auto-retry
// reset it to draft and reused the same plan, and the implementer would have
// stopped on the same question again — a loop only a human could break.
describe('enforcePlanQuestionBudget', () => {
  test('lets the round through while the budget lasts', async () => {
    const schedule = mock(() => {});
    expect(
      await enforcePlanQuestionBudget(1347, false, block(), { scheduleAutoAdopt: schedule }),
    ).toBe('allowed');
    expect(schedule).not.toHaveBeenCalled();
  });

  test('adopts the recommended option instead of blocking once the agent budget is spent', async () => {
    exhaustedAgent();
    const schedule = mock(() => {});
    const outcome = await enforcePlanQuestionBudget(1347, false, block(), {
      scheduleAutoAdopt: schedule,
    });
    expect(outcome).toBe('auto_adopt');
    expect(schedule).toHaveBeenCalledWith(1347);
    expect(mockBlock).not.toHaveBeenCalled();
    expect(mockRecordTransition).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: 1347, cause: 'plan_question_budget_auto_adopt' }),
    );
  });

  test('still blocks when the recommended option would change a gate', async () => {
    exhaustedAgent();
    const schedule = mock(() => {});
    await expect(
      enforcePlanQuestionBudget(1347, false, block({ mutatesGate: true }), {
        scheduleAutoAdopt: schedule,
      }),
    ).rejects.toThrow('lifetime cap');
    expect(mockBlock).toHaveBeenCalledTimes(1);
    expect(schedule).not.toHaveBeenCalled();
  });

  test('still blocks when the recommended option needs a human', async () => {
    exhaustedAgent();
    await expect(
      enforcePlanQuestionBudget(1347, false, block({ requiresOperatorAction: true }), {
        scheduleAutoAdopt: () => {},
      }),
    ).rejects.toThrow('lifetime cap');
    expect(mockBlock).toHaveBeenCalledTimes(1);
  });

  test('still blocks when there is no machine-readable recommendation', async () => {
    exhaustedAgent();
    await expect(
      enforcePlanQuestionBudget(1347, false, null, { scheduleAutoAdopt: () => {} }),
    ).rejects.toThrow('lifetime cap');
    expect(mockBlock).toHaveBeenCalledTimes(1);
  });

  test('never auto-adopts on the operator-wait axis', async () => {
    budget = {
      allowed: false,
      count: 0,
      limit: 3,
      operatorCount: 3,
      operatorLimit: 3,
      exhausted: 'operator',
    };
    await expect(
      enforcePlanQuestionBudget(1347, true, block(), { scheduleAutoAdopt: () => {} }),
    ).rejects.toThrow('operator lifetime cap');
    expect(mockBlock).toHaveBeenCalledTimes(1);
  });
});

// 2026-11-23: TempoRaid task 1403's planner kept producing a broken plan (a
// Codex output bug dropped lines), so every round asked the same question,
// the recommendation ("revise the plan") was adopted, and the planner failed
// again — five auto-adopted rounds in under an hour, even with auto-run
// paused. Auto-adoption is bounded; past it the task blocks as before.
describe('enforcePlanQuestionBudget — auto-adopt is bounded', () => {
  const spentBy = (count: number) => {
    budget = {
      allowed: false,
      count,
      limit: 3,
      operatorCount: 0,
      operatorLimit: 3,
      exhausted: 'agent',
    };
  };

  test('adopts for the first rounds past the cap', async () => {
    spentBy(4);
    const schedule = mock(() => {});
    expect(
      await enforcePlanQuestionBudget(1403, false, block(), { scheduleAutoAdopt: schedule }),
    ).toBe('auto_adopt');
    expect(schedule).toHaveBeenCalledTimes(1);
  });

  test('blocks once the auto-adopted rounds are used up', async () => {
    spentBy(5);
    const schedule = mock(() => {});
    await expect(
      enforcePlanQuestionBudget(1403, false, block(), { scheduleAutoAdopt: schedule }),
    ).rejects.toThrow('lifetime cap');
    expect(schedule).not.toHaveBeenCalled();
    expect(mockBlock).toHaveBeenCalledTimes(1);
  });
});

// Task 1537's 5th round: the recommended option needed a schema change and was
// adopted without a check; the supervisor had to overwrite it with revise-plan.
// NOTE: The marker is written literally so these cases also run on the previous
// gate, which adopted every one of them.
const HOLD_MARK = '<!-- rapitas:human-hold {"questionIds":["Q1"]} -->';

const HEAVY: Array<[string, Record<string, unknown>]> = [
  [
    'a schema change without a path',
    { label: 'PR の作成経路を記録する', consequence: 'PR のミラーに列を追加する' },
  ],
  ['a protected path', { label: 'services/workflow/phase-critic.ts を直す' }],
  ['a new dependency', { label: 'zod のパッケージを追加する' }],
];

describe('enforcePlanQuestionBudget — heavy recommendations wait for a person', () => {
  test.each(HEAVY)('holds %s instead of adopting it', async (_name, option) => {
    exhaustedAgent();
    const schedule = mock(() => {});
    const outcome: string = await enforcePlanQuestionBudget(
      1537,
      false,
      block(option),
      { scheduleAutoAdopt: schedule },
      `# 質問\n${HOLD_MARK}`,
    );
    expect(outcome).toBe('human_hold');
    expect(schedule).not.toHaveBeenCalled();
    expect(mockBlock).not.toHaveBeenCalled();
    expect(mockRecordTransition).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: 1537, cause: 'plan_question_budget_human_hold' }),
    );
  });

  test('a negated mention is still adopted', async () => {
    exhaustedAgent();
    const schedule = mock(() => {});
    expect(
      await enforcePlanQuestionBudget(
        1537,
        false,
        block({ label: '列は追加しない', consequence: 'スキーマ変更なし' }),
        { scheduleAutoAdopt: schedule },
      ),
    ).toBe('auto_adopt');
    expect(schedule).toHaveBeenCalledTimes(1);
  });

  test('refuses the save when a heavy round reached the gate without the marker', async () => {
    exhaustedAgent();
    const schedule = mock(() => {});
    await expect(
      enforcePlanQuestionBudget(1537, false, block(HEAVY[2]![1]), {
        scheduleAutoAdopt: schedule,
      }),
    ).rejects.toMatchObject({ code: 'PLAN_QUESTION_HOLD_UNMARKED' });
    expect(schedule).not.toHaveBeenCalled();
  });

  test('a heavy round past the auto-adopt limit still blocks, handing over the question', async () => {
    exhaustedAgent();
    budget.count = 5;
    await expect(
      enforcePlanQuestionBudget(
        1537,
        false,
        block(HEAVY[0]![1]),
        { scheduleAutoAdopt: () => {} },
        'QUESTION BODY',
      ),
    ).rejects.toThrow('lifetime cap');
    expect(mockBlock).toHaveBeenCalledWith(1537, 5, 3, 'agent', 'QUESTION BODY');
  });
});

describe('annotateHeavyQuestionForHuman', () => {
  const heavyBody = `# 質問\n\`\`\`json:options\n${JSON.stringify(block(HEAVY[0]![1]))}\n\`\`\``;
  const lightBody = `# 質問\n\`\`\`json:options\n${JSON.stringify(block())}\n\`\`\``;
  const annotate = async (content: string, status: string) => {
    const { annotateHeavyQuestionForHuman } = await import('./plan-question-budget-gate');
    return annotateHeavyQuestionForHuman(1537, content, status);
  };

  test('leaves the body alone within budget', async () => {
    expect(await annotate(heavyBody, 'plan_approved')).toBe(heavyBody);
  });

  test('marks a heavy round once the budget is spent', async () => {
    exhaustedAgent();
    const out = await annotate(heavyBody, 'plan_approved');
    expect(out.startsWith(heavyBody)).toBe(true);
    expect(out).toContain(HOLD_MARK);
  });

  test('leaves a light round and a body without options alone', async () => {
    exhaustedAgent();
    expect(await annotate(lightBody, 'plan_approved')).toBe(lightBody);
    expect(await annotate('自由記述の質問', 'plan_approved')).toBe('自由記述の質問');
    expect(await annotate('', 'plan_approved')).toBe('');
  });

  // While a held question waits, a re-save must not drop the marker.
  test.each([
    [3, false],
    [4, true],
  ])('re-save while awaiting with %i prior rounds marks: %s', async (count, marked) => {
    exhaustedAgent();
    budget.count = count;
    expect((await annotate(heavyBody, 'awaiting_question')).includes(HOLD_MARK)).toBe(marked);
  });

  // The fail-closed counts equal the limits, which would read as "within budget" here.
  test('a re-save marks a heavy round when the history cannot be read', async () => {
    exhaustedAgent();
    budget.unreadable = true;
    expect(await annotate(heavyBody, 'awaiting_question')).toContain(HOLD_MARK);
  });

  test('other statuses are not charged to the plan budget', async () => {
    exhaustedAgent();
    expect(await annotate(heavyBody, 'in_progress')).toBe(heavyBody);
  });
});
