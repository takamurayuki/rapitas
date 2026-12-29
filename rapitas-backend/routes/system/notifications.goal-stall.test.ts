/**
 * notifications route x goal stall notice
 *
 * Runs the real stall check with its default store and the real
 * createNotification against an in-memory Prisma stand-in, then reads
 * GET /notifications (the endpoint NotificationBell polls) and expects the
 * stall notice in the response.
 */
import { describe, it, expect, mock } from 'bun:test';

interface Row {
  id: number;
  type: string;
  title: string;
  message: string;
  link: string | null;
  metadata: string | null;
  isRead: boolean;
  createdAt: Date;
}
const rows: Row[] = [];
const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-12-22T09:00:00+09:00');
const old = new Date(NOW.getTime() - 10 * DAY);

const fakePrisma = {
  project: {
    findMany: async () => [
      {
        id: 7,
        name: 'AWS の学習',
        updatedAt: old,
        tasks: [{ status: 'todo', parentId: null, updatedAt: old }],
        milestones: [],
        reflections: [],
      },
    ],
  },
  notification: {
    create: async ({ data }: { data: Omit<Row, 'id' | 'isRead' | 'createdAt'> }) => {
      const row: Row = {
        id: rows.length + 1,
        isRead: false,
        createdAt: new Date(),
        ...data,
      } as Row;
      rows.push(row);
      return row;
    },
    count: async () => rows.filter((r) => !r.isRead).length,
    findFirst: async ({
      where,
    }: {
      where: { type: string; link: string; createdAt: { gt: Date } };
    }) =>
      rows.find(
        (r) =>
          r.type === where.type &&
          r.link === where.link &&
          r.createdAt.getTime() > where.createdAt.gt.getTime(),
      ) ?? null,
    findMany: async ({ take }: { take: number }) =>
      [...rows].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()).slice(0, take),
  },
};
mock.module('../../config/database', () => ({ prisma: fakePrisma }));

const { notifyStalledGoals } = await import('../../services/goals/goal-stall-notice');
const { notificationsRoutes } = await import('./notifications');

describe('GET /notifications with a goal stall notice', () => {
  it('returns the notice created by the real check for a goal idle 10 days', async () => {
    await notifyStalledGoals(NOW);
    const res = await notificationsRoutes.handle(new Request('http://localhost/notifications'));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Row[];
    const notice = body.find((n) => n.type === 'goal_stalled');
    expect(notice).toBeDefined();
    expect(notice?.link).toBe('/goals/detail?id=7');
    expect(notice?.message).toContain('AWS の学習');
    expect(notice?.message).toContain('10日');
  });

  it('does not add a second notice on the next day run', async () => {
    await notifyStalledGoals(new Date(NOW.getTime() + DAY));
    const res = await notificationsRoutes.handle(new Request('http://localhost/notifications'));
    const body = (await res.json()) as Row[];
    expect(body.filter((n) => n.type === 'goal_stalled')).toHaveLength(1);
  });
});
