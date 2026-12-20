import { describe, expect, test } from 'bun:test';
import { collectDecisions, listDecisions } from '../decision-inbox';
import { MAX_INBOX_ROWS } from '../decision-inbox-types';
import { fakeInboxStore, openPr, prCandidate, questionBody } from './decision-inbox-fakes';

const fourKinds = () =>
  fakeInboxStore({
    findHaltedTasks: async () => [
      { id: 1, title: 'c', haltReason: 'budget_cost_exceeded' },
      { id: 5, title: 't', haltReason: 'budget_time_exceeded' },
    ],
    findAwaitingQuestions: async () => [
      {
        taskId: 3,
        title: 'q',
        content: questionBody([
          {
            options: [{ key: 'A', mutatesGate: true }],
            recommended: 'A',
            recommendedReason: 'r',
          },
        ]),
      },
      {
        taskId: 2,
        title: 's',
        content: questionBody([{ options: [{ key: 'A' }] }], '## 質問1 認証'),
      },
      { taskId: 6, title: 'plain', content: questionBody([{ options: [{ key: 'A' }] }]) },
    ],
    findOpenPrCandidates: async () => [
      prCandidate({ taskId: 4, prNumber: 4 }),
      prCandidate({ taskId: 7, prNumber: 7 }),
    ],
  });

const files = async (pr: { prNumber: number }) =>
  openPr(pr.prNumber === 4 ? ['.husky/pre-commit'] : ['src/a.ts']);

describe('listDecisions', () => {
  test('returns all four kinds with counts and the four attributes, and nothing else', async () => {
    const out = await listDecisions(fourKinds(), files);
    expect(out.counts).toEqual({
      protectedPathPr: 1,
      specDecision: 1,
      securitySpec: 1,
      budgetHalt: 1,
    });
    expect(out.items.map((i) => [i.kind, i.taskId])).toEqual([
      ['protectedPathPr', 4],
      ['specDecision', 3],
      ['securitySpec', 2],
      ['budgetHalt', 1],
    ]);
    for (const i of out.items) {
      expect(typeof i.summary).toBe('string');
      expect(typeof i.recommended).toBe('string');
      expect(typeof i.recommendedReason).toBe('string');
    }
    expect(out.items.find((i) => i.kind === 'specDecision')!.recommendedReason).toBe('r');
  });

  test('empty inbox lists nothing with zero counts', async () => {
    const out = await listDecisions(fakeInboxStore(), async () => openPr([]));
    expect(out.items).toEqual([]);
    expect(out.counts).toEqual({
      protectedPathPr: 0,
      specDecision: 0,
      securitySpec: 0,
      budgetHalt: 0,
    });
  });

  test('beyond the display cap, counts still cover every pending decision', async () => {
    const n = MAX_INBOX_ROWS + 5;
    const halted = Array.from({ length: n }, (_, i) => ({
      id: i + 1,
      title: `t${i}`,
      haltReason: 'budget_cost_exceeded',
    }));
    const store = fakeInboxStore({
      findHaltedTasks: async () => halted,
      countTasksById: async (ids) => ids.length, // the DB count over the classified ids
    });
    const list = await listDecisions(store, async () => openPr([]));
    expect(list.items).toHaveLength(MAX_INBOX_ROWS);
    expect(list.counts.budgetHalt).toBe(n);
    // The sync works on the uncapped collection, so the 201st task is excluded too.
    const all = await collectDecisions(store, async () => openPr([]));
    expect(all.items).toHaveLength(n);
  });

  test('a PR whose lookup failed is reported as unknown, not as decided', async () => {
    const store = fakeInboxStore({
      findOpenPrCandidates: async () => [prCandidate({ taskId: 9, prNumber: 9 })],
    });
    const all = await collectDecisions(store, async () => {
      throw new Error('gh down');
    });
    expect(all.items).toEqual([]);
    expect([...all.unknownTaskIds]).toEqual([9]);
  });
});
