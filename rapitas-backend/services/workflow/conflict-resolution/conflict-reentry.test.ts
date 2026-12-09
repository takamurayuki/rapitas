/**
 * conflict-reentry tests
 *
 * Which stop row counts, when detection gives up, and when the prompt section is
 * shown. Git and the worktree are injected; the transition table is a fake that
 * honours the query's own ordering and filter.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

type Stored = { id: number; at: number; cause: string; metadata: string | null };
type Query = {
  where: { cause?: { in: string[] } };
  orderBy: Array<Record<string, 'desc' | 'asc'>>;
  take?: number;
};

let table: Stored[] = [];
let failing = false;
type Session = { taskId: number; at: number; worktreePath: string | null };
let sessions: Session[] = [];

const select = (q: Query) => {
  if (failing) throw new Error('db down');
  const value = (r: Stored, key: string) => (key === 'createdAt' ? r.at : r.id);
  return table
    .filter((r) => !q.where.cause || q.where.cause.in.includes(r.cause))
    .sort((a, b) => {
      for (const order of q.orderBy) {
        const [key, dir] = Object.entries(order)[0]!;
        const diff = value(a, key) - value(b, key);
        if (diff !== 0) return dir === 'desc' ? -diff : diff;
      }
      return 0;
    })
    .slice(0, q.take);
};

mock.module('../../../config/database', () => ({
  prisma: {
    workflowTransition: {
      findMany: async (q: Query) => select(q),
      findFirst: async (q: Query) => select(q)[0] ?? null,
    },
    agentSession: {
      findFirst: async (q: {
        where: { config: { taskId: number }; worktreePath: { not: null } };
        orderBy: { createdAt: 'desc' };
      }) =>
        sessions
          .filter((s) => s.taskId === q.where.config.taskId && s.worktreePath !== null)
          .sort((a, b) => b.at - a.at)[0] ?? null,
    },
  },
  ensureDatabaseConnection: async () => {},
}));

const { detectConflictReentry, buildConflictReentrySection, defaultReentryDeps } =
  await import('./conflict-reentry');
type Deps = NonNullable<Parameters<typeof detectConflictReentry>[1]>;

const record = {
  version: 1,
  baseBranch: 'develop',
  files: [{ path: 'old.ts', type: 'other' }],
  types: ['other'],
  nextEntry: 'resolve_conflicts_first',
};
const stored = (id: number, cause: string, metadata: unknown, at = id): Stored => ({
  id,
  at,
  cause,
  metadata: metadata === null ? null : JSON.stringify(metadata),
});
const stop = (id: number, at = id) =>
  stored(id, 'verify_pr_not_created', { taskStatusTo: 'blocked', conflictRecord: record }, at);

const probe = mock(async () => ({ status: 'conflicted' as const, files: ['now.ts'] }));
const injected = {
  latestWorktree: async () => '/wt',
  usable: () => true,
  probe,
};
/** Only git and disk are injected; the transition read stays the production one. */
const detect = (over: Partial<Deps> = {}) =>
  detectConflictReentry(1, { ...defaultReentryDeps, ...injected, ...over });
const found = { baseBranch: 'develop', files: ['now.ts'] };

beforeEach(() => {
  table = [stop(1)];
  failing = false;
  sessions = [];
  probe.mockClear();
});

describe('detectConflictReentry', () => {
  test('reports the files measured now, not the recorded ones', async () => {
    expect(await detect()).toEqual(found);
    expect(probe).toHaveBeenCalledWith('/wt', 'develop');
  });

  test('missing rows or worktree yield no re-entry', async () => {
    expect(await detect({ latestWorktree: async () => null })).toBeNull();
    expect(await detect({ usable: () => false })).toBeNull();
    table = [];
    expect(await detect()).toBeNull();
    table = [stored(1, 'verify_pr_not_created', null)];
    expect(await detect()).toBeNull();
    expect(probe).not.toHaveBeenCalled();
    // The production reads, with no agent session recorded.
    table = [stop(1)];
    expect(await detectConflictReentry(1)).toBeNull();
  });

  test('a read or probe failure resumes as before', async () => {
    failing = true;
    expect(await detectConflictReentry(1)).toBeNull();
    failing = false;
    const boom = async () => {
      throw new Error('boom');
    };
    expect(await detect({ probe: boom })).toBeNull();
    expect(await detect({ latestWorktree: boom })).toBeNull();
    expect(await detect({ usable: boom })).toBeNull();
    expect(await detect({ probe: async () => ({ status: 'unverifiable', note: 'x' }) })).toBeNull();
    expect(await detect({ probe: async () => ({ status: 'clean' }) })).toBeNull();
    // A failure leaves nothing in flight behind it.
    expect(await detect()).toEqual(found);
  });

  test('probes the newest recorded worktree of this task', async () => {
    sessions = [
      { taskId: 1, at: 1, worktreePath: '/old' },
      { taskId: 1, at: 2, worktreePath: '/new' },
      { taskId: 1, at: 3, worktreePath: null },
      { taskId: 2, at: 4, worktreePath: '/other-task' },
    ];
    await detect({ latestWorktree: defaultReentryDeps.latestWorktree });
    expect(probe).toHaveBeenCalledWith('/new', 'develop');
  });

  test('searches the latest 100 transitions for the stop', async () => {
    const notices = (count: number) =>
      Array.from({ length: count }, (_, i) => stored(i + 2, 'blocked_escalated', {}));
    table = [stop(1), ...notices(99)];
    expect(await detect()).toEqual(found);
    table = [stop(1), ...notices(100)];
    expect(await detect()).toBeNull();
  });

  test('concurrent detections share one probe', async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const slow = mock(async () => {
      await gate;
      return { status: 'conflicted' as const, files: ['now.ts'] };
    });

    const both = Promise.all([detect({ probe: slow }), detect({ probe: slow })]);
    await Bun.sleep(10);
    release();

    expect(await both).toEqual([found, found]);
    expect(slow).toHaveBeenCalledTimes(1);
    // The next retry measures again.
    expect(await detect()).toEqual(found);
    expect(probe).toHaveBeenCalledTimes(1);
  });

  test('escalation rows are skipped and ties break by id', async () => {
    const other = (id: number) => stored(id, 'hang_backstop', { taskStatusTo: 'blocked' }, 5);
    table = [stored(9, 'blocked_escalated', {}, 9), stop(3, 5), other(2)];
    expect(await detect()).toEqual(found);
    table = [stored(9, 'blocked_escalated', {}, 9), stop(2, 5), other(3)];
    expect(await detect()).toBeNull();
  });

  test('a lightweight retry conflict counts as the latest stop', async () => {
    table = [
      stored(1, 'hang_backstop', { taskStatusTo: 'blocked' }),
      stored(2, 'verify_pr_retry_lightweight', { conflictRecord: record }),
    ];
    expect(await detect()).toEqual(found);
    // Without a record it is still the latest stop, so the older conflict is not used.
    table = [stop(1), stored(2, 'verify_pr_retry_lightweight', { commit: false })];
    expect(await detect()).toBeNull();
  });
});

describe('buildConflictReentrySection', () => {
  const retried = (id: number, files: unknown) =>
    stored(id, 'task_retried', {
      from: 'blocked',
      conflictReentry: { baseBranch: 'develop', files },
    });

  test.each(['ja', 'en'] as const)('section lists every conflicted file (%s)', async (language) => {
    for (const count of [1, 100]) {
      const files = Array.from({ length: count }, (_, i) => `src/f${i}.ts`);
      table = [retried(1, files)];
      const section = await buildConflictReentrySection(1, language);
      expect(section.split('\n').filter((l) => l.startsWith('- `'))).toEqual(
        files.map((f) => `- \`${f}\``),
      );
      expect(section).toContain(String(count));
    }
  });

  test('section disappears after the implementer completes', async () => {
    table = [retried(1, ['a.ts'])];
    expect(await buildConflictReentrySection(1, 'ja')).toContain('a.ts');
    // An unrelated row does not end it, so a crashed implementer run is told again.
    table.push(stored(2, 'agent_failed', {}));
    expect(await buildConflictReentrySection(1, 'ja')).toContain('a.ts');
    table.push(stored(3, 'phase_completed:implementer', {}));
    expect(await buildConflictReentrySection(1, 'ja')).toBe('');
    // A later retry that found no conflict shows nothing either.
    table.push(stored(4, 'task_retried', { from: 'blocked' }));
    expect(await buildConflictReentrySection(1, 'ja')).toBe('');
  });

  test('unreadable or malformed metadata yields no section', async () => {
    for (const files of [[], 'a.ts', [1], ['']]) {
      table = [retried(1, files)];
      expect(await buildConflictReentrySection(1, 'ja')).toBe('');
    }
    table = [{ id: 1, at: 1, cause: 'task_retried', metadata: '{' }];
    expect(await buildConflictReentrySection(1, 'ja')).toBe('');
    table = [];
    expect(await buildConflictReentrySection(1, 'en')).toBe('');
    failing = true;
    expect(await buildConflictReentrySection(1, 'en')).toBe('');
  });
});
