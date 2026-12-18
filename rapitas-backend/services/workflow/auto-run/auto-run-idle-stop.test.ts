/**
 * auto-run-idle-stop.test
 *
 * Unit tests for the idle judgement (task 1991): every verdict, the query
 * conditions, the read order and the consecutive-failure warning.
 */
import { describe, it, expect, mock, beforeEach } from 'bun:test';

const warn = mock((..._args: unknown[]) => {});
const noop = () => {};
mock.module('../../../config/logger', () => ({
  createLogger: () => ({ info: noop, warn, error: noop, debug: noop }),
}));

const { judgeIdleTheme } = await import('./auto-run-idle-stop');

const IDLE_SINCE = new Date('2026-12-01T00:00:00Z');

let awaiting = 0;
let eligible = 0;
let answerAt: Date | null = null;
let failReads = false;
const reads: string[] = [];

const count = mock(async ({ where }: { where: Record<string, unknown> }) => {
  if (failReads) throw new Error('db down');
  if (where.workflowStatus === 'awaiting_question') {
    reads.push('awaiting');
    return awaiting;
  }
  reads.push('eligible');
  return eligible;
});
const findFirst = mock(async ({ where }: { where: { createdAt: { gt: Date } } }) => {
  if (failReads) throw new Error('db down');
  return answerAt && answerAt.getTime() > where.createdAt.gt.getTime() ? { id: 1 } : null;
});
const prisma = { task: { count }, workflowTransition: { findFirst } } as never;

const judge = (expired: boolean, themeId = 7) =>
  judgeIdleTheme(prisma, themeId, IDLE_SINCE.toISOString(), expired);

beforeEach(async () => {
  failReads = false;
  awaiting = 0;
  eligible = 0;
  answerAt = null;
  // A successful judgement clears the per-theme failure counter between tests.
  await judge(true);
  reads.length = 0;
  warn.mockClear();
  count.mockClear();
  findFirst.mockClear();
});

describe('judgeIdleTheme — after the countdown expired', () => {
  it('stops with nothing to do and nothing awaiting', async () => {
    expect((await judge(true)).action).toBe('stop');
  });

  it('holds while a task awaits an answer', async () => {
    awaiting = 1;
    expect((await judge(true)).action).toBe('hold');
    expect(reads).toEqual(['awaiting', 'eligible']);
  });

  it('resumes when eligible work exists, even with another task awaiting', async () => {
    awaiting = 1;
    eligible = 2;
    expect(await judge(true)).toEqual({ action: 'resume', todo: 2 });
  });

  it('reads the awaiting count before the eligible count', async () => {
    await judge(true);
    expect(reads).toEqual(['awaiting', 'eligible']);
  });

  it('counts every open awaiting task of the theme, ignoring finished ones', async () => {
    await judge(true);
    expect(count.mock.calls[0]?.[0]).toEqual({
      where: {
        themeId: 7,
        workflowStatus: 'awaiting_question',
        status: { notIn: ['done', 'completed', 'cancelled', 'failed', 'archived'] },
      },
    });
  });
});

describe('judgeIdleTheme — during the countdown', () => {
  it('resumes after an answer newer than idleSince', async () => {
    eligible = 1;
    answerAt = new Date(IDLE_SINCE.getTime() + 1);
    expect(await judge(false)).toEqual({ action: 'resume', todo: 1 });
  });

  it('waits for an answer at or before idleSince', async () => {
    eligible = 1;
    answerAt = IDLE_SINCE;
    expect((await judge(false)).action).toBe('wait');
    answerAt = new Date(IDLE_SINCE.getTime() - 1);
    expect((await judge(false)).action).toBe('wait');
    expect(findFirst).toHaveBeenCalledTimes(2);
  });

  it('waits when the answered task is not eligible', async () => {
    answerAt = new Date(IDLE_SINCE.getTime() + 1);
    expect((await judge(false)).action).toBe('wait');
    expect(reads).toEqual(['eligible']);
  });

  it('looks for a transition leaving awaiting_question in this theme', async () => {
    await judge(false);
    expect(findFirst.mock.calls[0]?.[0]).toEqual({
      where: {
        fromStatus: 'awaiting_question',
        toStatus: { not: 'awaiting_question' },
        createdAt: { gt: IDLE_SINCE },
        task: { themeId: 7 },
      },
      select: { id: true },
    } as never);
  });
});

describe('judgeIdleTheme — read failures', () => {
  it('is unreadable instead of treating the counts as zero', async () => {
    failReads = true;
    expect((await judge(true)).action).toBe('unreadable');
    expect((await judge(false)).action).toBe('unreadable');
  });

  it('warns once after three consecutive read failures', async () => {
    failReads = true;
    for (let i = 0; i < 2; i++) await judge(true);
    expect(warn).not.toHaveBeenCalled();
    for (let i = 0; i < 4; i++) await judge(true);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('restarts the failure streak after a successful read', async () => {
    failReads = true;
    for (let i = 0; i < 2; i++) await judge(true, 9);
    failReads = false;
    await judge(true, 9);
    failReads = true;
    for (let i = 0; i < 2; i++) await judge(true, 9);
    expect(warn).not.toHaveBeenCalled();
    await judge(true, 9);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
