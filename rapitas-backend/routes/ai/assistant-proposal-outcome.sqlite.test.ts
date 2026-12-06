/**
 * assistant-proposal-outcome.sqlite.test
 *
 * The outcome route's lookups on real SQLite: the existing outcome row is found by
 * an exact match on `argumentsJson`, so a proposal whose id is a prefix of
 * another's (1 and 11) never reads the other's row, a repeat finds its own row,
 * and a decline rewritten as an adoption stays one row. A fake table would accept
 * any `where` clause.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { aiClientStub } from '../../tests/helpers/ai-client-stub';
import { closeDb, db } from '../../services/supervision/answer-records/answer-record.fixture';

mock.module('../../utils/ai-client', () => aiClientStub({}));
mock.module('../../config/database', () => ({
  ensureDatabaseConnection: () => Promise.resolve(),
  prisma: db,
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

const draft = (id: number, title: string) =>
  db.assistantAction.create({
    data: {
      id,
      capabilityId: 'task.draft',
      status: 'proposed',
      resultJson: JSON.stringify({
        proposal: { title, description: 'd', acceptanceCriteria: ['A'], fixedCriteria: [] },
      }),
    },
  });
const create = (id: number, taskId: number, title: string) =>
  db.assistantAction.create({
    data: {
      id,
      capabilityId: 'task.create',
      status: 'executed',
      taskId,
      argumentsJson: JSON.stringify({ title, description: 'd', acceptanceCriteria: ['A'] }),
    },
  });
const outcomes = () => db.assistantAction.findMany({ where: { capabilityId: 'proposal.outcome' } });

beforeEach(async () => {
  await db.assistantAction.deleteMany();
  // Proposals 1 and 11: the id of one is a prefix of the other's JSON text.
  await draft(1, '一つ目');
  await create(2, 501, '一つ目');
  await draft(11, '十一番目');
  await create(12, 511, '十一番目の書き換え');
});
afterAll(closeDb);

describe('proposal.outcome lookups on real rows', () => {
  test('each proposal gets its own row and its own verdict', async () => {
    const a = await post({ proposalId: 1, outcome: 'adopted', taskIds: [501] });
    const b = await post({ proposalId: 11, outcome: 'adopted', taskIds: [511] });
    expect(a.json.outcome).toBe('adopted_as_is');
    expect(b.json.outcome).toBe('adopted_edited');
    expect(await outcomes()).toHaveLength(2);
  });

  test('a repeat finds its own row, not the prefix-sharing one', async () => {
    await post({ proposalId: 11, outcome: 'adopted', taskIds: [511] });
    const first = await post({ proposalId: 1, outcome: 'adopted', taskIds: [501] });
    const again = await post({ proposalId: 1, outcome: 'adopted', taskIds: [501] });
    expect(again.json).toMatchObject({ duplicate: true, outcome: 'adopted_as_is' });
    expect(again.json.actionId).toBe(first.json.actionId);
    expect(await outcomes()).toHaveLength(2);
  });

  test('a decline of one proposal does not block the adoption of another', async () => {
    await post({ proposalId: 11, outcome: 'declined' });
    const out = await post({ proposalId: 1, outcome: 'adopted', taskIds: [501] });
    expect(out.json.outcome).toBe('adopted_as_is');
    expect(await outcomes()).toHaveLength(2);
  });

  test('a decline rewritten as an adoption stays one row', async () => {
    const declined = await post({ proposalId: 11, outcome: 'declined' });
    const adopted = await post({ proposalId: 11, outcome: 'adopted', taskIds: [511] });
    expect(adopted.json.actionId).toBe(declined.json.actionId);
    const rows = await outcomes();
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0].resultJson ?? '{}').outcome).toBe('adopted_edited');
  });

  test('an adoption is not read from a create row made before the proposal', async () => {
    await create(3, 777, '一つ目'); // id 3 is after proposal 1 but not a match for task 999
    const out = await post({ proposalId: 1, outcome: 'adopted', taskIds: [999] });
    expect(out.status).toBe(409);
    expect(await outcomes()).toHaveLength(0);
  });

  test('a proposal id that was never stored is 404 and writes nothing', async () => {
    expect((await post({ proposalId: 99, outcome: 'declined' })).status).toBe(404);
    expect(await outcomes()).toHaveLength(0);
  });
});
