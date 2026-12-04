import { describe, expect, test } from 'bun:test';
import { collectSpecDecisions } from '../decision-inbox-spec';
import { fakeInboxStore, questionBody } from './decision-inbox-fakes';

const rows = (content: string) => async () => [{ taskId: 10, title: 't', content }];

describe('collectSpecDecisions', () => {
  test('includes a question whose option mutates a gate, carrying the recommendation', async () => {
    const store = fakeInboxStore({
      findAwaitingQuestions: rows(
        questionBody([
          {
            options: [{ key: 'A' }, { key: 'B', mutatesGate: true }],
            recommended: 'A',
            recommendedReason: '理由A',
          },
        ]),
      ),
    });
    const items = await collectSpecDecisions(store);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      taskId: 10,
      kind: 'specDecision',
      summary: '要約1',
      recommended: 'A',
      recommendedReason: '理由A',
    });
  });

  test('includes a question whose option requires operator action', async () => {
    const store = fakeInboxStore({
      findAwaitingQuestions: rows(
        questionBody([{ options: [{ key: 'A', requiresOperatorAction: true }] }]),
      ),
    });
    const items = await collectSpecDecisions(store);
    expect(items).toHaveLength(1);
    expect(items[0]!.recommended).toBe('');
  });

  test('skips unmarked, unparseable and missing questions', async () => {
    for (const content of [
      questionBody([{ options: [{ key: 'A' }, { key: 'B' }] }]),
      'no block here',
      '```json:options\n{broken\n```',
      '',
    ]) {
      const store = fakeInboxStore({ findAwaitingQuestions: rows(content) });
      expect(await collectSpecDecisions(store)).toEqual([]);
    }
  });

  test('includes only the question the server marked as a human hold', async () => {
    const body = questionBody([
      { id: 'Q1', options: [{ key: 'A' }], recommended: 'A' },
      { id: 'Q2', options: [{ key: 'A' }] },
    ]);
    const store = fakeInboxStore({
      findAwaitingQuestions: rows(`${body}\n<!-- rapitas:human-hold {"questionIds":["Q1"]} -->`),
    });
    expect(await collectSpecDecisions(store)).toMatchObject([
      { taskId: 10, kind: 'specDecision', summary: '要約1', recommended: 'A' },
    ]);
  });

  test('reports only the marked question of several', async () => {
    const store = fakeInboxStore({
      findAwaitingQuestions: rows(
        questionBody([
          { id: 'Q1', options: [{ key: 'A' }] },
          { id: 'Q2', options: [{ key: 'A', mutatesGate: true }] },
        ]),
      ),
    });
    expect(await collectSpecDecisions(store)).toHaveLength(1);
  });
});
