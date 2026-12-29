/**
 * rapi-delegation.routes.test
 *
 * Task 1746: the delegation route only reads. No method can enable a kind over
 * HTTP; the start-up setting is the only switch. Task 2292: the production route
 * counts why questions were left to a person, over a filtering DB stand-in.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { createRapiDelegationRoutes, type DelegationOverview } from './rapi-delegation.routes';

interface Row {
  id: number;
  createdAt: Date;
  capabilityId?: string;
  cause?: string;
  argumentsJson?: string;
  resultJson?: string;
  metadata?: string;
}
let actions: Row[] = [];
let transitions: Row[] = [];
let failRead = false;
let nextId = 0;

/** Applies the conditions the reader asks for, so a missing filter shows in the counts. */
const matching = (rows: Row[], where: Record<string, unknown> = {}) =>
  rows.filter((row) =>
    Object.entries(where).every(([key, cond]) => {
      if (key === 'createdAt') {
        if (cond instanceof Date) return row.createdAt.getTime() === cond.getTime();
        return row.createdAt >= (cond as { gte: Date }).gte;
      }
      if (key === 'capabilityId' || key === 'cause' || key === 'argumentsJson')
        return row[key] === cond;
      throw Error(`unexpected condition ${key}`);
    }),
  );
const prisma = {
  assistantAction: {
    create: async ({ data }: { data: Omit<Row, 'id'> }) =>
      actions.push({ ...data, id: (nextId += 1) }),
    updateMany: async () => {
      throw Error('not expected: each pause here is written once');
    },
    findMany: async ({ where }: { where?: Record<string, unknown> } = {}) => {
      if (failRead && where?.capabilityId === 'supervision.delegation-skip') throw Error('down');
      return matching(actions, where);
    },
  },
  workflowTransition: {
    findMany: async ({ where }: { where?: Record<string, unknown> } = {}) =>
      matching(transitions, where),
  },
};
mock.module('../../config/database', () => ({ prisma }));

const overview: DelegationOverview = {
  enabled: ['criteria_adoption'],
  kinds: [
    {
      category: 'criteria_adoption',
      state: 'active',
      activationId: 'a',
      baselineBad: 1,
      recentBad: 0,
      reason: 'listed',
      at: '2026-12-04T00:00:00.000Z',
    },
  ],
  skippedByReason: { kind_disabled: 1 },
};
let reads = 0;
const app = createRapiDelegationRoutes(async () => {
  reads += 1;
  return overview;
});
const call = (method: string) =>
  app.handle(
    new Request('http://localhost/supervision/delegation', {
      method,
      headers: { 'content-type': 'application/json', 'x-rapitas-source': 'ui' },
      ...(method === 'GET'
        ? {}
        : { body: JSON.stringify({ category: 'design_choice', enabled: true }) }),
    }),
  );

describe('rapi delegation routes', () => {
  test('GET returns the overview', async () => {
    const res = await call('GET');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, ...overview });
  });

  test.each(['POST', 'PUT', 'PATCH', 'DELETE'])('%s cannot change delegation', async (method) => {
    const before = reads;
    const res = await call(method);
    expect(res.status).toBe(404);
    expect(reads).toBe(before);
  });
});

const DAY = 24 * 60 * 60 * 1000;
const ago = (ms: number) => new Date(Date.now() - ms);
const skipRow = (pauseId: number, reason: string, createdAt = ago(DAY)) =>
  actions.push({
    id: (nextId += 1),
    createdAt,
    capabilityId: 'supervision.delegation-skip',
    argumentsJson: `skip:pause:${pauseId}`,
    resultJson: JSON.stringify({ reason, pauseTransitionId: pauseId }),
  });
const auditRow = (pauseId: number) =>
  actions.push({
    id: (nextId += 1),
    createdAt: ago(DAY / 2),
    capabilityId: 'supervision.delegated-answer',
    argumentsJson: `delegated:pause:${pauseId}`,
  });
const markedTransition = (pauseId: number) =>
  transitions.push({
    id: (nextId += 1),
    createdAt: ago(DAY / 2),
    cause: 'question_resolved',
    metadata: JSON.stringify({
      rapiDelegation: {
        v: 1,
        category: 'criteria_adoption',
        activationId: 'a',
        pauseTransitionId: pauseId,
        shadowActionId: 1,
      },
    }),
  });
const overviewNow = async () => {
  const { rapiDelegationRoutes } = await import('./rapi-delegation.routes');
  const res = await rapiDelegationRoutes.handle(
    new Request('http://localhost/supervision/delegation'),
  );
  expect(res.status).toBe(200);
  return (await res.json()) as DelegationOverview;
};

describe('GET /supervision/delegation skippedByReason', () => {
  beforeEach(() => {
    actions = [];
    transitions = [];
    failRead = false;
  });

  test('GET returns skippedByReason from the stored records', async () => {
    // Written by the function the delegation pass writes with, so the formats cannot drift.
    const { recordDelegationSkip } =
      await import('../../services/supervision/delegation/delegation-skip-record');
    const leave = (id: number, reason: 'kind_disabled' | 'excluded' | 'no_shadow', age = DAY) =>
      recordDelegationSkip(prisma, { id, taskId: id, createdAt: ago(age) }, reason);
    await leave(1, 'kind_disabled'); // scenes 1 and 2: one row however many passes
    await leave(3, 'excluded'); // scene 3: the updated reason
    await leave(4, 'no_shadow'); // scene 4: answered later; scene 5 leaves no row
    auditRow(4);
    await leave(6, 'kind_disabled', 8 * DAY); // scene 6
    expect(actions).toHaveLength(5);
    expect((await overviewNow()).skippedByReason).toEqual({ kind_disabled: 1, excluded: 1 });
  });

  test('skippedByReason is empty without records', async () => {
    expect((await overviewNow()).skippedByReason).toEqual({});
  });

  test('counts a pause exactly 7 days old and drops an older one', async () => {
    const { readSkippedByReason } =
      await import('../../services/supervision/delegation/delegation-skip-record');
    const now = new Date('2026-12-24T00:00:00.000Z');
    skipRow(1, 'excluded', new Date(now.getTime() - 7 * DAY));
    skipRow(2, 'stopping', new Date(now.getTime() - 7 * DAY - 1));
    expect(await readSkippedByReason(prisma, now)).toEqual({ excluded: 1 });
  });

  test('counts one reason per pause', async () => {
    skipRow(1, 'no_shadow');
    skipRow(1, 'excluded');
    expect((await overviewNow()).skippedByReason).toEqual({ excluded: 1 });
  });

  test('drops a pause answered under delegation', async () => {
    skipRow(1, 'no_shadow');
    auditRow(1);
    expect((await overviewNow()).skippedByReason).toEqual({});
  });

  test('drops a marked pause without the audit record', async () => {
    skipRow(1, 'no_shadow');
    skipRow(2, 'no_shadow');
    markedTransition(1);
    expect((await overviewNow()).skippedByReason).toEqual({ no_shadow: 1 });
  });

  test('skips an unreadable record', async () => {
    skipRow(1, 'excluded');
    skipRow(2, 'excluded');
    actions[1].resultJson = '{broken';
    expect((await overviewNow()).skippedByReason).toEqual({ excluded: 1 });
  });

  test('returns null when the records cannot be read', async () => {
    failRead = true;
    expect((await overviewNow()).skippedByReason).toBeNull();
  });
});
