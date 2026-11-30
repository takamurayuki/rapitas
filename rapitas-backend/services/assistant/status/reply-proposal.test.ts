/**
 * reply-proposal tests
 *
 * "<id> の質問に A で答えて" and "推奨で答えて" turned into a proposal the
 * confirmation card shows. Nothing is sent from here; these tests check which
 * task and which options the card would preselect.
 */
import { describe, expect, test } from 'bun:test';
import { proposeReply } from './reply-proposal';
import { source, task } from './status-source.fixture';

function block(questions: unknown[]): string {
  return ['# 質問', '```json:options', JSON.stringify({ questions }), '```'].join('\n');
}

const TWO_QUESTIONS = block([
  {
    id: 'Q1',
    summary: '方式',
    options: [
      { key: 'A', label: '方式A' },
      { key: 'B', label: '方式B', requiresOperatorAction: true },
    ],
    recommended: 'A',
    recommendedReason: '計画の§設計判断の根拠',
  },
  {
    id: 'Q2',
    summary: '範囲',
    options: [
      { key: 'X', label: '狭く' },
      { key: 'Y', label: '広く' },
    ],
    recommended: '',
    recommendedReason: '',
  },
]);

const waiting = (id: number) => task(id, { workflowStatus: 'awaiting_question' });

describe('proposeReply', () => {
  test('a numbered reply preselects the named key where it exists', async () => {
    const d = await proposeReply(
      source({ tasks: [waiting(1588)], questions: { 1588: TWO_QUESTIONS } }),
      { text: '1588 の質問に A で答えて' },
    );
    expect(d.status).toBe('ready');
    if (d.status !== 'ready') return;
    expect(d.taskId).toBe(1588);
    expect(d.questions[0]).toMatchObject({ id: 'Q1', selectedKey: 'A' });
    // Q2 has no A: left for the person instead of spreading one letter.
    expect(d.questions[1]).toMatchObject({ id: 'Q2', selectedKey: null, note: 'keyMissing' });
    expect(d.questions[0].options[1].warnings).toContain('requiresOperatorAction');
  });

  test('"推奨で" picks each recommendation and marks the one without', async () => {
    const d = await proposeReply(
      source({ tasks: [waiting(1588)], questions: { 1588: TWO_QUESTIONS } }),
      { text: '推奨で答えて' },
    );
    if (d.status !== 'ready') throw new Error(d.status);
    expect(d.questions[0].selectedKey).toBe('A');
    expect(d.questions[1]).toMatchObject({ selectedKey: null, note: 'noRecommendation' });
  });

  test('no id and one waiting task: that task', async () => {
    const d = await proposeReply(
      source({ tasks: [waiting(1588)], questions: { 1588: TWO_QUESTIONS } }),
      { text: '推奨で答えて' },
    );
    expect(d).toMatchObject({ status: 'ready', taskId: 1588 });
  });

  test('no id, several waiting, and the recent task is one of them: the recent one', async () => {
    const d = await proposeReply(
      source({
        tasks: [waiting(1588), waiting(1589)],
        questions: { 1588: TWO_QUESTIONS, 1589: TWO_QUESTIONS },
      }),
      { text: '推奨で答えて', recentTaskId: 1589 },
    );
    expect(d).toMatchObject({ status: 'ready', taskId: 1589 });
  });

  test('no id, several waiting, nothing recent: the candidates to choose from', async () => {
    const d = await proposeReply(source({ tasks: [waiting(1588), waiting(1589)] }), {
      text: '推奨で答えて',
      recentTaskId: 42,
    });
    expect(d.status).toBe('choose');
    if (d.status === 'choose') expect(d.candidates.map((c) => c.id)).toEqual([1588, 1589]);
  });

  test('nothing waiting', async () => {
    const d = await proposeReply(source(), { text: '推奨で答えて' });
    expect(d.status).toBe('none');
  });

  test('a task that is not waiting for an answer says its stage', async () => {
    const d = await proposeReply(source({ tasks: [task(1600)] }), {
      text: '1600 の質問に A で答えて',
    });
    expect(d).toMatchObject({ status: 'notAwaiting', taskId: 1600, workflowStatus: 'in_progress' });
  });

  test('an unknown task', async () => {
    const d = await proposeReply(source(), { text: '9999 の質問に A で答えて' });
    expect(d).toMatchObject({ status: 'notFound', taskId: 9999 });
  });

  test('a question.md without a machine-readable block cannot be prefilled', async () => {
    const d = await proposeReply(
      source({ tasks: [waiting(1588)], questions: { 1588: '# 質問\n自由に書いてください' } }),
      { text: '1588 の質問に A で答えて' },
    );
    expect(d).toMatchObject({ status: 'noBlock', taskId: 1588 });
  });
});
