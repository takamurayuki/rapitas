/**
 * concern-source-hygiene.test
 *
 * Machine-filed concerns nobody promoted within the expiry window are dismissed
 * with a reason; people's and security filings are never expired. Per-source
 * stats show which sources turn into work.
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';

type Row = { id: number; tags: string; sourceId: string; createdAt: Date };

let rows: Row[] = [];
const updates: Array<{ id: number; data: { sourceId: string; tags: string } }> = [];

const knowledgeEntry = {
  findMany: mock(async (args: { where: { sourceId?: string; createdAt?: { lt: Date } } }) =>
    rows.filter(
      (r) =>
        (args.where.sourceId === undefined || r.sourceId === args.where.sourceId) &&
        (args.where.createdAt === undefined || r.createdAt < args.where.createdAt.lt),
    ),
  ),
  update: mock(
    async (args: { where: { id: number }; data: { sourceId: string; tags: string } }) => {
      updates.push({ id: args.where.id, data: args.data });
      return {};
    },
  ),
};

mock.module('../../config/database', () => ({ prisma: { knowledgeEntry } }));

const { expireStaleAutoConcerns, getConcernSourceStats, CONCERN_EXPIRY_DAYS } =
  await import('./concern-source-hygiene');

const NOW = Date.UTC(2026, 11, 5);
const DAY = 86_400_000;
const row = (id: number, source: string | null, ageDays: number, sourceId = 'open'): Row => ({
  id,
  tags: JSON.stringify(['severity:medium', ...(source ? [`source:${source}`] : [])]),
  sourceId,
  createdAt: new Date(NOW - ageDays * DAY),
});

beforeEach(() => {
  rows = [];
  updates.length = 0;
});

describe('expireStaleAutoConcerns', () => {
  test.each([
    {
      name: 'old machine filing',
      r: row(1, 'verification', CONCERN_EXPIRY_DAYS + 1),
      expired: true,
    },
    { name: 'old agent filing', r: row(2, 'agent', CONCERN_EXPIRY_DAYS + 1), expired: true },
    {
      name: 'young machine filing',
      r: row(3, 'verification', CONCERN_EXPIRY_DAYS - 1),
      expired: false,
    },
    { name: 'old user filing', r: row(4, 'user', 90), expired: false },
    { name: 'old operator filing', r: row(5, 'operator', 90), expired: false },
    { name: 'old security scan', r: row(6, 'vuln_scan', 90), expired: false },
    { name: 'old filing with no source', r: row(7, null, 90), expired: false },
  ])('$name → expired=$expired', async ({ r, expired }) => {
    rows = [r];

    const n = await expireStaleAutoConcerns(NOW);

    expect(n).toBe(expired ? 1 : 0);
    expect(updates.length).toBe(expired ? 1 : 0);
    if (expired) {
      expect(updates[0].data.sourceId).toBe('dismissed');
      expect(JSON.parse(updates[0].data.tags)).toContain('dismissed:expired');
    }
  });
});

describe('getConcernSourceStats', () => {
  test('counts each outcome per source and the share that became work', async () => {
    rows = [
      row(1, 'verification', 1, 'open'),
      row(2, 'verification', 1, 'task_10'),
      row(3, 'verification', 1, 'dismissed'),
      row(4, 'verification', 1, 'resolved'),
      row(5, 'user', 1, 'open'),
      row(6, null, 1, 'task_11'),
    ];

    const stats = await getConcernSourceStats();

    expect(stats.find((s) => s.source === 'verification')).toEqual({
      source: 'verification',
      total: 4,
      open: 1,
      taskCreated: 1,
      dismissed: 1,
      resolved: 1,
      promotedRate: 0.5,
    });
    expect(stats.find((s) => s.source === 'unknown')?.taskCreated).toBe(1);
    expect(stats.map((s) => s.source)).toEqual(['verification', 'unknown', 'user']);
  });
});
