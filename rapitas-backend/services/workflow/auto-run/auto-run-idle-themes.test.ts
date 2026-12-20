/**
 * auto-run-idle-themes.test
 *
 * Stop / hold / resume behaviour of idle themes with an injected clock (task
 * 1991). Uses the real timer predicates and an in-memory ThemeAutoRun row.
 */
import { describe, it, expect, mock, beforeEach } from 'bun:test';

const noop = () => {};
const silent = { info: noop, warn: noop, error: noop, debug: noop };
mock.module('../../../config/logger', () => ({
  getBackendLogFilePath: () => '/tmp/rapitas-test/backend.log',
  logger: silent,
  createLogger: () => silent,
}));
mock.module('../../../config/database', () => ({ prisma: {} }));
mock.module('./auto-run-lifecycle', () => ({ broadcastAutoRunUpdateImpl: noop }));
const logCycleEvent = mock((_event: string, _payload: Record<string, unknown>) => {});
mock.module('../../observability', () => ({ logCycleEvent }));
mock.module('./backlog-task-promoter', () => ({
  hasPromotableBacklog: async () => false,
  promoteBacklogForTheme: async () => 0,
}));

const realTimer = await import('./auto-run-idle-timer');
let concernOpen = false;
const attemptCriticalConcernBypass = mock(async (_themeId: number) => concernOpen);
const stopThemeForIdleTimeout = mock(async (_themeId: number) => undefined);
const shouldRefillBacklogNow = mock(async () => true);
mock.module('./auto-run-idle-timer', () => ({
  ...realTimer,
  getIdleStopMinutes: async () => 60,
  countHumanOriginTodo: async () => 0,
  attemptCriticalConcernBypass,
  stopThemeForIdleTimeout,
  shouldRefillBacklogNow,
  markSelfRefillSucceeded: async () => undefined,
}));

const { processIdleThemesImpl } = await import('./auto-run-idle-themes');

const IDLE_SINCE = new Date('2026-12-01T00:00:00Z');
const at = (minutes: number) => new Date(IDLE_SINCE.getTime() + minutes * 60_000);

let awaiting = 0;
let eligible = 0;
let answerAt: Date | null = null;
let failReads = false;
let onRead: (() => void) | null = null;
// Tests asserting that nothing happened also check this, so they cannot pass unexecuted.
const reads: string[] = [];
let row = { enabled: true, status: 'idle', idleSince: IDLE_SINCE as Date | null };

/** Applies what a user's answer changes: the park ends and the task becomes eligible. */
function answer(when: Date): void {
  awaiting = 0;
  eligible = 1;
  answerAt = when;
}

const prisma = {
  task: {
    count: async ({ where }: { where: { workflowStatus?: unknown } }) => {
      const isAwaiting = where.workflowStatus === 'awaiting_question';
      reads.push(isAwaiting ? 'awaiting' : 'eligible');
      if (failReads) throw new Error('db down');
      const result = isAwaiting ? awaiting : eligible;
      const hook = onRead;
      onRead = null;
      hook?.();
      return result;
    },
  },
  workflowTransition: {
    findFirst: async ({ where }: { where: { createdAt: { gt: Date } } }) => {
      reads.push('transition');
      return answerAt && answerAt.getTime() > where.createdAt.gt.getTime() ? { id: 1 } : null;
    },
  },
  themeAutoRun: {
    updateMany: async ({
      where,
      data,
    }: {
      where: { enabled?: boolean; status?: string };
      data: Partial<typeof row>;
    }) => {
      if (where.enabled !== undefined && where.enabled !== row.enabled) return { count: 0 };
      if (where.status !== undefined && where.status !== row.status) return { count: 0 };
      row = { ...row, ...data };
      return { count: 1 };
    },
  },
} as never;

/** One idle pass over the row as the tick would have read it. */
const pass = (now: Date) =>
  processIdleThemesImpl(prisma, [{ themeId: 7, ...row, idleStoppedAt: null } as never], now);

const resumeCauses = () =>
  logCycleEvent.mock.calls
    .filter(([event]) => event === 'theme.resumed')
    .map(([, payload]) => payload.cause);

beforeEach(() => {
  awaiting = 0;
  eligible = 0;
  answerAt = null;
  failReads = false;
  onRead = null;
  reads.length = 0;
  concernOpen = false;
  row = { enabled: true, status: 'idle', idleSince: IDLE_SINCE };
  for (const m of [
    logCycleEvent,
    attemptCriticalConcernBypass,
    stopThemeForIdleTimeout,
    shouldRefillBacklogNow,
  ]) {
    m.mockClear();
  }
});

describe('idle themes — countdown expiry', () => {
  it('stops an expired theme with nothing to do and nothing awaiting', async () => {
    expect(await pass(at(61))).toBe(true);
    expect(stopThemeForIdleTimeout).toHaveBeenCalledWith(7);
  });

  it('holds an expired theme while a task awaits an answer', async () => {
    awaiting = 1;
    expect(await pass(at(61))).toBe(false);
    expect(reads).toEqual(['awaiting', 'eligible']);
    expect(attemptCriticalConcernBypass).toHaveBeenCalledWith(7);
    expect(stopThemeForIdleTimeout).not.toHaveBeenCalled();
    expect(row).toEqual({ enabled: true, status: 'idle', idleSince: IDLE_SINCE });
  });

  it('resumes at expiry when eligible work exists', async () => {
    eligible = 1;
    expect(await pass(at(61))).toBe(false);
    expect(row.status).toBe('running');
    expect(resumeCauses()).toEqual(['eligible_at_expiry']);
    expect(stopThemeForIdleTimeout).not.toHaveBeenCalled();
  });

  it('resumes a held theme once the answer makes a task eligible', async () => {
    awaiting = 1;
    await pass(at(61));
    answer(at(62));
    await pass(at(63));
    expect(row.status).toBe('running');
  });

  it('treats exactly the timeout as expired', async () => {
    expect(await pass(at(60))).toBe(true);
  });

  it('resumes a held theme for an urgent concern', async () => {
    awaiting = 1;
    concernOpen = true;
    await pass(at(61));
    expect(row.status).toBe('running');
    expect(resumeCauses()).toEqual(['concern_bypass']);
  });

  it('never self-refills while holding', async () => {
    awaiting = 1;
    await pass(at(61));
    expect(attemptCriticalConcernBypass).toHaveBeenCalledWith(7);
    expect(shouldRefillBacklogNow).not.toHaveBeenCalled();
  });
});

describe('idle themes — answers during the countdown', () => {
  it('resumes during the countdown after an answer', async () => {
    answer(at(5));
    await pass(at(10));
    expect(row.status).toBe('running');
    expect(resumeCauses()).toEqual(['question_answered']);
  });

  it('ignores an answer not newer than idleSince', async () => {
    answer(IDLE_SINCE);
    await pass(at(10));
    expect(reads).toEqual(['transition']);
    expect(attemptCriticalConcernBypass).toHaveBeenCalledWith(7);
    expect(row.status).toBe('idle');
  });

  it('does not resume twice for the same answer', async () => {
    answer(at(5));
    await pass(at(10));
    row = { enabled: true, status: 'idle', idleSince: at(11) };
    reads.length = 0;
    await pass(at(12));
    expect(reads).toEqual(['transition']);
    expect(row.status).toBe('idle');
    expect(resumeCauses()).toHaveLength(1);
  });
});

describe('idle themes — interruptions and failures', () => {
  it('does not resume a theme the user stopped during the judgement', async () => {
    eligible = 1;
    const state = { themeId: 7, ...row, idleStoppedAt: null } as never;
    onRead = () => {
      row = { ...row, enabled: false };
    };
    await processIdleThemesImpl(prisma, [state], at(61));
    expect(reads).toEqual(['awaiting', 'eligible']);
    expect(row).toMatchObject({ enabled: false, status: 'idle' });
    expect(resumeCauses()).toEqual([]);
  });

  it('does not stop when the answer lands between the two reads', async () => {
    awaiting = 1;
    onRead = () => answer(at(61));
    expect(await pass(at(61))).toBe(false);
    expect(reads).toEqual(['awaiting', 'eligible']);
    expect(resumeCauses()).toEqual(['eligible_at_expiry']);
    expect(stopThemeForIdleTimeout).not.toHaveBeenCalled();
  });

  it('does nothing when a read fails', async () => {
    failReads = true;
    expect(await pass(at(61))).toBe(false);
    expect(reads).toEqual(['awaiting']);
    expect(stopThemeForIdleTimeout).not.toHaveBeenCalled();
    expect(row.status).toBe('idle');
    failReads = false;
    expect(await pass(at(62))).toBe(true);
  });
});
