/**
 * milestone-create-criteria-routes.test
 *
 * POST /milestones accepts acceptance criteria, stores them as sent, and refuses
 * values it could not show back.
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';
import { Elysia } from 'elysia';

// Keeps what `create` received so GET reads back exactly what was stored.
let row: Record<string, unknown> | null = null;

const mockPrisma = {
  milestone: {
    create: mock((args: { data: Record<string, unknown> }) => {
      row = { id: 1, acceptanceCriteria: null, ...args.data };
      return Promise.resolve(row);
    }),
    findUnique: mock(() => Promise.resolve(row)),
  },
};

mock.module('../../../config/database', () => ({
  ensureDatabaseConnection: () => Promise.resolve(),
  prisma: mockPrisma,
}));
mock.module('../../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, error: () => {}, warn: () => {}, debug: () => {} }),
}));

const { milestonesRoutes } = await import('../../../routes/organization/milestones');
const { errorHandler } = await import('../../../middleware/error-handler');

const app = new Elysia().use(errorHandler).use(milestonesRoutes);

const post = (extra: Record<string, unknown>) =>
  app.handle(
    new Request('http://localhost/milestones', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '基礎固め', projectId: 1, ...extra }),
    }),
  );

const getStored = async () => {
  const res = await app.handle(new Request('http://localhost/milestones/1'));
  return (await res.json()).acceptanceCriteria as string | null;
};

const createdData = () => mockPrisma.milestone.create.mock.calls[0][0].data;

const expectRefused = async (value: unknown) => {
  const res = await post({ acceptanceCriteria: value });
  expect(res.status).toBe(400);
  expect(JSON.stringify(await res.json())).toContain('acceptanceCriteria');
  expect(mockPrisma.milestone.create).not.toHaveBeenCalled();
};

beforeEach(() => {
  row = null;
  mockPrisma.milestone.create.mockClear();
});

describe('POST /milestones — acceptance criteria', () => {
  test('stores the criteria as sent and returns them from GET', async () => {
    const criteria = ['模試で7割', '過去問3年分'];
    const res = await post({ acceptanceCriteria: criteria });
    expect(res.status).toBe(200);
    expect(createdData().acceptanceCriteria).toBe(JSON.stringify(criteria));
    expect((await res.json()).acceptanceCriteria).toBe(JSON.stringify(criteria));
    expect(await getStored()).toBe(JSON.stringify(criteria));
  });

  test('keeps surrounding spaces and duplicates as sent', async () => {
    const criteria = [' 模試で7割 ', '模試で7割', ' 模試で7割 '];
    expect((await post({ acceptanceCriteria: criteria })).status).toBe(200);
    expect(await getStored()).toBe(JSON.stringify(criteria));
  });

  test('leaves the criteria null when omitted', async () => {
    expect((await post({})).status).toBe(200);
    expect(createdData()).not.toHaveProperty('acceptanceCriteria');
    expect(await getStored()).toBeNull();
  });

  test('stores an empty list as an empty JSON array', async () => {
    expect((await post({ acceptanceCriteria: [] })).status).toBe(200);
    expect(await getStored()).toBe('[]');
  });

  test.each([
    ['null', null],
    ['a string', '模試で7割'],
    ['a number', 7],
    ['an object', { a: '模試で7割' }],
  ])('refuses a value that is not an array: %s', async (_name, value) => {
    await expectRefused(value);
  });

  test.each([
    ['a number', 1],
    ['null', null],
    ['an array', ['x']],
  ])('refuses a non-string item: %s', async (_name, item) => {
    await expectRefused(['模試で7割', item]);
  });

  test.each([
    ['empty', ''],
    ['half-width spaces', '   '],
    ['full-width space', '　'],
    ['newlines', '\n\n'],
  ])('refuses a blank item: %s', async (_name, item) => {
    await expectRefused(['模試で7割', item]);
  });

  test('accepts the limits exactly', async () => {
    const criteria = Array.from({ length: 10 }, () => 'あ'.repeat(500));
    expect((await post({ acceptanceCriteria: criteria })).status).toBe(200);
    expect(await getStored()).toBe(JSON.stringify(criteria));
  });

  test('refuses more than 10 items', async () => {
    await expectRefused(Array.from({ length: 11 }, (_, i) => `条件${i}`));
  });

  test('refuses an item longer than 500 characters', async () => {
    await expectRefused(['あ'.repeat(501)]);
  });

  test('answers 500 and stores nothing when the write fails', async () => {
    mockPrisma.milestone.create.mockRejectedValueOnce(new Error('write failed'));
    expect((await post({ acceptanceCriteria: ['模試で7割'] })).status).toBe(500);
    expect(row).toBeNull();
  });

  test('answers 500 on a failed read and keeps the stored criteria', async () => {
    await post({ acceptanceCriteria: ['模試で7割'] });
    mockPrisma.milestone.findUnique.mockRejectedValueOnce(new Error('read failed'));
    const res = await app.handle(new Request('http://localhost/milestones/1'));
    expect(res.status).toBe(500);
    expect(await getStored()).toBe(JSON.stringify(['模試で7割']));
  });
});
