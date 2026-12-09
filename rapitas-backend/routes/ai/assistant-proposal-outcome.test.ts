/**
 * assistant-proposal-outcome.test
 *
 * Fixes how a draft card's end is judged: the server compares the stored proposal
 * with the stored create request, so an unedited adoption, an edit and a decline
 * are told apart without trusting the client, and repeats change nothing.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { aiClientStub } from '../../tests/helpers/ai-client-stub';

type Row = Record<string, unknown> & { id: number };
let rows: Row[] = [];

type Where = Record<string, unknown>;
const matches = (row: Row, where: Where = {}) =>
  Object.entries(where).every(([key, want]) => {
    const have = row[key];
    if (want && typeof want === 'object') {
      const w = want as { in?: unknown[]; gt?: number };
      if (w.in) return w.in.includes(have);
      if (w.gt !== undefined) return (have as number) > w.gt;
    }
    return have === want;
  });

const assistantAction = {
  create: async ({ data }: { data: Record<string, unknown> }) => {
    const row = { id: rows.length + 1, ...data } as Row;
    rows.push(row);
    return { id: row.id };
  },
  findFirst: async ({ where }: { where: Where }) => rows.find((r) => matches(r, where)) ?? null,
  findMany: async ({ where }: { where: Where }) => rows.filter((r) => matches(r, where)),
  update: async ({ where, data }: { where: { id: number }; data: Record<string, unknown> }) => {
    Object.assign(rows.find((r) => r.id === where.id) as Row, data);
    return {};
  },
};
mock.module('../../utils/ai-client', () => aiClientStub({}));
mock.module('../../config/database', () => ({
  prisma: { assistantAction },
  ensureDatabaseConnection: async () => {},
}));

const { assistantProposalOutcomeRoutes } = await import('./assistant-proposal-outcome');

const post = async (body: unknown) => {
  const res = await assistantProposalOutcomeRoutes.handle(
    new Request('http://localhost/proposal-outcome', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
};
const outcomeRows = () => rows.filter((r) => r.capabilityId === 'proposal.outcome');

const taskProposal = {
  title: '設定を直す',
  description: '説明',
  acceptanceCriteria: ['A が動く'],
  fixedCriteria: [],
};
const seedTask = (sent: Record<string, unknown>, create = true) => {
  rows.push({
    id: 1,
    capabilityId: 'task.draft',
    status: 'proposed',
    resultJson: JSON.stringify({ proposal: taskProposal }),
  });
  if (create) {
    rows.push({
      id: 2,
      capabilityId: 'task.create',
      status: 'executed',
      taskId: 77,
      argumentsJson: JSON.stringify(sent),
    });
  }
};
const same = { title: '設定を直す', description: '説明', acceptanceCriteria: ['A が動く'] };

beforeEach(() => {
  rows = [];
});

describe('task proposal', () => {
  test('adopted without edits', async () => {
    seedTask(same);
    const out = await post({ proposalId: 1, outcome: 'adopted', taskIds: [77] });
    expect(out.status).toBe(200);
    expect(out.json.outcome).toBe('adopted_as_is');
    expect(JSON.parse(outcomeRows()[0].resultJson as string).createdActionId).toBe(2);
  });

  test('adopted after editing', async () => {
    seedTask({ ...same, title: '設定を消す' });
    const out = await post({ proposalId: 1, outcome: 'adopted', taskIds: [77] });
    expect(out.json.outcome).toBe('adopted_edited');
    expect(JSON.parse(outcomeRows()[0].resultJson as string).changed).toEqual(['title']);
  });

  test('declined', async () => {
    seedTask(same, false);
    const out = await post({ proposalId: 1, outcome: 'declined' });
    expect(out.json.outcome).toBe('declined');
    expect(outcomeRows()).toHaveLength(1);
  });

  test('a repeated notice adds no row', async () => {
    seedTask(same);
    await post({ proposalId: 1, outcome: 'adopted', taskIds: [77] });
    const again = await post({ proposalId: 1, outcome: 'adopted', taskIds: [77] });
    expect(again.json.duplicate).toBe(true);
    expect(outcomeRows()).toHaveLength(1);
  });

  test('two notices at once make one row', async () => {
    seedTask(same);
    await Promise.all([
      post({ proposalId: 1, outcome: 'adopted', taskIds: [77] }),
      post({ proposalId: 1, outcome: 'adopted', taskIds: [77] }),
    ]);
    expect(outcomeRows()).toHaveLength(1);
  });

  test('a decline after adoption is ignored', async () => {
    seedTask(same);
    await post({ proposalId: 1, outcome: 'adopted', taskIds: [77] });
    const out = await post({ proposalId: 1, outcome: 'declined' });
    expect(out.json.outcome).toBe('adopted_as_is');
    expect(outcomeRows()).toHaveLength(1);
  });

  test('adoption after a decline replaces the decline', async () => {
    seedTask(same);
    await post({ proposalId: 1, outcome: 'declined' });
    await post({ proposalId: 1, outcome: 'adopted', taskIds: [77] });
    expect(outcomeRows()).toHaveLength(1);
    expect(JSON.parse(outcomeRows()[0].resultJson as string).outcome).toBe('adopted_as_is');
  });

  test('no create row: 409 and nothing recorded', async () => {
    seedTask(same, false);
    const out = await post({ proposalId: 1, outcome: 'adopted', taskIds: [77] });
    expect(out.status).toBe(409);
    expect(outcomeRows()).toHaveLength(0);
  });

  test('adoption without task ids is 400', async () => {
    seedTask(same);
    expect((await post({ proposalId: 1, outcome: 'adopted' })).status).toBe(400);
  });

  test('an unknown proposal is 404', async () => {
    expect((await post({ proposalId: 99, outcome: 'declined' })).status).toBe(404);
  });
});

describe('roadmap proposal', () => {
  const seed = (sentSteps: unknown) => {
    rows.push({
      id: 1,
      capabilityId: 'roadmap.draft',
      status: 'executed',
      resultJson: JSON.stringify({
        proposal: { steps: [{ title: '一歩', criteria: ['X', 'Y'] }] },
      }),
    });
    rows.push({
      id: 2,
      capabilityId: 'roadmap.commit',
      status: 'executed',
      argumentsJson: JSON.stringify({ goal: 'g', steps: 1, sentSteps }),
      resultJson: JSON.stringify({ taskIds: [5, 6] }),
    });
  };

  test('adopted without edits', async () => {
    seed([{ title: '一歩', criteria: ['Y', 'X'] }]);
    const out = await post({ proposalId: 1, outcome: 'adopted', taskIds: [5] });
    expect(out.json.outcome).toBe('adopted_as_is');
  });

  test('adopted after dropping a criterion', async () => {
    seed([{ title: '一歩', criteria: ['X'] }]);
    const out = await post({ proposalId: 1, outcome: 'adopted', taskIds: [5, 6] });
    expect(out.json.outcome).toBe('adopted_edited');
  });

  test('task ids the commit did not make are not found', async () => {
    seed([{ title: '一歩', criteria: ['X', 'Y'] }]);
    expect((await post({ proposalId: 1, outcome: 'adopted', taskIds: [9] })).status).toBe(409);
  });

  test('declined', async () => {
    seed([]);
    expect((await post({ proposalId: 1, outcome: 'declined' })).json.outcome).toBe('declined');
  });
});
