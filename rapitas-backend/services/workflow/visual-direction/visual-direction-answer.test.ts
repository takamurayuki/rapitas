/**
 * visual-direction-answer.test
 *
 * A person's answer through applyQuestionAnswerByKind, and the question-timeout
 * judgement on it (task 2061).
 */
import { describe, it, expect, mock, beforeEach } from 'bun:test';
import { installMocks, resetState, state, uiTask } from './visual-direction.test-helpers';

installMocks();
mock.module('../publication-cancellation-guard', () => ({
  isLatestExecutionCancelled: async () => false,
}));
const resume = mock(async (_p: unknown) => {
  state.tasks[0].workflowStatus = 'draft';
  return { taskId: 10, fromStatus: 'awaiting_question', toStatus: 'draft', source: 'x' };
});
mock.module('../../../routes/workflow/handlers/workflow-handlers-resume-continuation', () => ({
  applyResumeFromQuestionAnswerLocked: resume,
}));
mock.module('../../../routes/workflow/handlers/workflow-handlers-resume', () => ({
  applyIntakeQuestionAnswerLocked: async () => ({ taskId: 10, ok: true, toStatus: 'draft' }),
}));

const { applyQuestionAnswerByKind } =
  await import('../../../routes/workflow/handlers/workflow-handlers-resume-dispatch');
const { runVisualDirectionGate } = await import('./visual-direction-gate');
const { applyScreenMockAnswer } = await import('./visual-direction-answer');
const { classifyStaleQuestion } = await import('../question-timeout/question-timeout-classify');

const answer = (key: string, over: Record<string, unknown> = {}) =>
  applyQuestionAnswerByKind({
    taskId: 10,
    actor: 'user',
    answer: '回答',
    selections: [{ questionId: 'screen-mock-r1', selectedKey: key }],
    ...over,
  });
const chosen = () => state.transitions.filter((t) => t.cause === 'visual_direction_chosen');
const criteria = () => JSON.parse(state.tasks[0].acceptanceCriteria as string) as string[];
const ask = () =>
  runVisualDirectionGate({ ...state.tasks[0], theme: { workingDirectory: '/proj' } });

beforeEach(async () => {
  resetState();
  resume.mockClear();
  state.tasks.push(uiTask(10));
  await ask();
});

describe('answering the visual direction question', () => {
  it('records the choice, adds the criterion and resumes', async () => {
    const r = await answer('mock-2', { comments: [{ text: '角を丸く', target: null }] });
    expect(r.toStatus).toBe('draft');
    expect(resume).toHaveBeenCalledTimes(1);
    const meta = JSON.parse(chosen()[0].metadata);
    expect(meta).toMatchObject({ mockId: 'mock-2', system: 'GOV.UK Design System' });
    expect(meta.comments[0].text).toBe('角を丸く');
    expect(criteria()).toHaveLength(2);
    expect(criteria()[1]).toContain('docs/design/visual.css');
  });

  it('applying the same choice twice keeps one criterion', async () => {
    const meta = JSON.parse(state.transitions[state.transitions.length - 1].metadata);
    const input = {
      taskId: 10,
      actor: 'user',
      selections: [{ questionId: 'screen-mock-r1', selectedKey: 'mock-1' }],
      meta,
    };
    await applyScreenMockAnswer(input);
    await applyScreenMockAnswer(input);
    expect(criteria()).toHaveLength(2);
  });

  it('remakes the three with the reason', async () => {
    state.prompts = [];
    const r = await answer('none', { answer: 'もっと落ち着いた色' });
    expect(r.toStatus).toBe('awaiting_question');
    expect(state.prompts).toHaveLength(3);
    expect(state.prompts[0]).toContain('もっと落ち着いた色');
    expect(state.questions.get(10)).toContain('screen-mock-r2');
    expect(resume).not.toHaveBeenCalled();
  });

  it('recovers from a failed round and from one a restart left being made', async () => {
    state.failModel = true;
    await answer('none', { answer: '暗い' });
    state.failModel = false;
    const again = (round: number) =>
      answer('regenerate', {
        selections: [{ questionId: `screen-mock-r${round}`, selectedKey: 'regenerate' }],
      });
    await again(2);
    expect(state.questions.get(10)).toContain('json:screen-mocks');

    const meta = JSON.parse(state.transitions[state.transitions.length - 1].metadata);
    state.transitions[state.transitions.length - 1].metadata = JSON.stringify({
      ...meta,
      state: 'generating',
      mocks: [],
    });
    state.prompts = [];
    await again(3);
    expect(state.prompts).toHaveLength(3);
    expect(state.prompts[0]).toContain('暗い');
    expect(state.questions.get(10)).toContain('screen-mock-r4');
  });

  it('two remakes sent together make one new round', async () => {
    state.prompts = [];
    const results = await Promise.allSettled([
      answer('none', { answer: '暗い' }),
      answer('none', { answer: '暗い' }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(state.prompts).toHaveLength(3);
  });

  it('rejects a blank reason, a non-person, a stale round and comments on none', async () => {
    const bad = [
      () => answer('none', { answer: '　' }),
      () => answer('mock-1', { actor: 'system' }),
      () =>
        answer('mock-1', {
          selections: [{ questionId: 'screen-mock-r0', selectedKey: 'mock-1' }],
        }),
      () => answer('none', { comments: [{ text: 'x', target: null }] }),
      () => answer('regenerate'),
    ];
    for (const attempt of bad) await expect(attempt()).rejects.toThrow();
    expect(chosen()).toHaveLength(0);
    expect(state.tasks[0].workflowStatus).toBe('awaiting_question');
  });

  it('is only notified, never adopted or held, when the wait runs out', () => {
    const verdict = classifyStaleQuestion({
      pause: { cause: 'visual_direction_question' } as never,
      content: state.questions.get(10)!,
      themeAutoRunStopped: false,
      adoptedCount: 0,
      overrideHold: false,
    });
    expect(verdict).toEqual({ action: 'notify', reason: 'marked' });
  });

  it('is excluded from the operator-only shortcut', async () => {
    const { judgeOperatorOnlyAnswer } =
      await import('../../../routes/workflow/handlers/resume/operator-only-verified-route');
    const judged = await judgeOperatorOnlyAnswer({
      taskId: 10,
      previousStatus: 'verify_done',
      selections: [{ questionId: 'screen-mock-r1', selectedKey: 'mock-1' }],
      pause: { cause: 'visual_direction_question', createdAt: new Date() },
    });
    expect(judged).toBeNull();
  });
});
