/**
 * auto-run-idle-resume-race.test
 *
 * Every idle-side resume path against a user stop or pause that lands while the
 * path is still deciding, or just before its write (task 1991). The user's
 * write must survive; the same path without interruption must resume.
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
mock.module('../../observability', () => ({ logCycleEvent: noop }));

interface Row {
  enabled: boolean;
  status: string;
  idleSince: Date | null;
  idleStoppedAt: Date | null;
}

const IDLE_SINCE = new Date('2026-12-01T00:00:00Z');
const at = (minutes: number) => new Date(IDLE_SINCE.getTime() + minutes * 60_000);

/** What each user action leaves in the row (see theme-auto-run-mutations). */
const USER_ACTIONS: Record<string, Partial<Row>> = {
  'stop requested': { status: 'stopping' },
  'stop finalized': { enabled: false, status: 'idle', idleSince: null, idleStoppedAt: null },
  paused: { status: 'paused_user' },
};

let row: Row;
let interrupt: () => void = noop;
let interruptBeforeWrite = false;
/** The await that decides the path under test; the user acts while it is pending. */
let deciding = '';

function decide<T>(step: string, value: T): T {
  if (step === deciding && !interruptBeforeWrite) interrupt();
  return value;
}

let backlog = false;
let humanTodo = 0;
let concern = false;
let eligible = 0;
let manualTodo = 0;
let awaiting = 0;
let answered = false;

mock.module('./backlog-task-promoter', () => ({
  hasPromotableBacklog: async () => decide('backlog', backlog),
  promoteBacklogForTheme: async () => 0,
}));
// Like the real startAutoRun this writes unconditionally, so a resume path that
// goes back to it overwrites the user's write here too.
mock.module('./theme-auto-run-service', () => ({
  startAutoRun: async () => {
    if (interruptBeforeWrite) interrupt();
    row = { enabled: true, status: 'running', idleSince: null, idleStoppedAt: null };
  },
}));
const realTimer = await import('./auto-run-idle-timer');
mock.module('./auto-run-idle-timer', () => ({
  ...realTimer,
  getIdleStopMinutes: async () => 60,
  countHumanOriginTodo: async () => decide('human', humanTodo),
  attemptCriticalConcernBypass: async () => decide('concern', concern),
  stopThemeForIdleTimeout: async () => undefined,
  shouldRefillBacklogNow: async () => false,
  markSelfRefillSucceeded: async () => undefined,
}));

const { processIdleThemesImpl } = await import('./auto-run-idle-themes');

const prisma = {
  task: {
    count: async ({ where }: { where: Record<string, unknown> }) => {
      if (where.workflowStatus === 'awaiting_question') return awaiting;
      if (where.autoCreatedFromBacklog === false) return decide('manual', manualTodo);
      return decide('eligible', eligible);
    },
  },
  workflowTransition: { findFirst: async () => (answered ? { id: 1 } : null) },
  themeAutoRun: {
    updateMany: async ({
      where,
      data,
    }: {
      where: { enabled?: boolean; status?: string; idleStoppedAt?: { not: null } };
      data: Partial<Row>;
    }) => {
      if (interruptBeforeWrite) interrupt();
      if (where.enabled !== undefined && where.enabled !== row.enabled) return { count: 0 };
      if (where.status !== undefined && where.status !== row.status) return { count: 0 };
      if (where.idleStoppedAt && row.idleStoppedAt === null) return { count: 0 };
      row = { ...row, ...data };
      return { count: 1 };
    },
  },
} as never;

const armed: Row = { enabled: true, status: 'idle', idleSince: IDLE_SINCE, idleStoppedAt: null };
const stopped: Row = { ...armed, enabled: false, idleStoppedAt: at(60) };

const PATHS = [
  {
    path: 'new work with no idleSince',
    start: { ...armed, idleSince: null },
    deciding: 'eligible',
    set: () => (eligible = 1),
  },
  {
    path: 'promotable backlog with no idleSince',
    start: { ...armed, idleSince: null },
    deciding: 'backlog',
    set: () => (backlog = true),
  },
  { path: 'human-filed task', start: armed, deciding: 'human', set: () => (humanTodo = 1) },
  {
    path: 'answered question',
    start: armed,
    deciding: 'eligible',
    set: () => {
      answered = true;
      eligible = 1;
    },
  },
  {
    path: 'concern while counting',
    start: armed,
    deciding: 'concern',
    set: () => (concern = true),
  },
  {
    path: 'eligible work at expiry',
    start: armed,
    minutes: 61,
    deciding: 'eligible',
    set: () => (eligible = 1),
  },
  {
    path: 'concern while holding',
    start: armed,
    minutes: 61,
    deciding: 'concern',
    set: () => {
      awaiting = 1;
      concern = true;
    },
  },
  {
    path: 'manual task after a timer stop',
    start: stopped,
    deciding: 'manual',
    set: () => (manualTodo = 1),
  },
  {
    path: 'concern after a timer stop',
    start: stopped,
    deciding: 'concern',
    set: () => (concern = true),
  },
];

beforeEach(() => {
  backlog = concern = answered = interruptBeforeWrite = false;
  humanTodo = eligible = manualTodo = awaiting = 0;
  interrupt = noop;
});

/** Runs one idle pass over the row as the tick read it, before the user acted. */
async function pass(scenario: (typeof PATHS)[number]): Promise<void> {
  row = { ...scenario.start };
  deciding = scenario.deciding;
  scenario.set();
  await processIdleThemesImpl(
    prisma,
    [{ themeId: 7, ...row } as never],
    at(scenario.minutes ?? 10),
  );
}

describe.each(PATHS)('idle resume — $path', (scenario) => {
  it('resumes when nobody interrupts', async () => {
    await pass(scenario);
    expect(row).toMatchObject({ enabled: true, status: 'running', idleStoppedAt: null });
  });

  describe.each(Object.entries(USER_ACTIONS))('user %s', (_name, written) => {
    it.each([
      ['while deciding', false],
      ['just before the write', true],
    ])('%s is not overwritten', async (_when, beforeWrite) => {
      let acted = false;
      interruptBeforeWrite = beforeWrite;
      interrupt = () => {
        if (acted) return;
        acted = true;
        row = { ...row, ...written };
      };
      await pass(scenario);
      expect(acted).toBe(true);
      expect(row).toEqual({ ...scenario.start, ...written });
    });
  });
});
