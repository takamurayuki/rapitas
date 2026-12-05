/**
 * conflict-pr-precheck.test
 *
 * Case table for closing a conflict-resolution task whose PR is already merged
 * or closed. The fake DB really matches the `where` of the conditional update
 * against the row, so a wrong condition shows up as a skipped write.
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';
import { isNonRunnableTaskSkip } from './queue-skip-policy';

const noop = () => {};
mock.module('../../config/logger', () => ({
  createLogger: () => ({ info: noop, warn: noop, error: noop, debug: noop }),
}));
mock.module('../../config', () => ({ prisma: {} }));

const { closeSettledConflictPrTask } = await import('./conflict-pr-precheck');
type Deps = NonNullable<Parameters<typeof closeSettledConflictPrTask>[2]>;
type Task = Parameters<typeof closeSettledConflictPrTask>[0];

let row: Record<string, unknown>;
let writes: Array<Record<string, unknown>>;
let transitions: Array<Record<string, unknown>>;
let txCreates: number;
let reads: Array<[string, number, string | undefined]>;
let completionModes: string[];

const tx = {
  task: {
    updateMany: async (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
      const matches = Object.entries(args.where).every(([key, value]) => row[key] === value);
      if (!matches) return { count: 0 };
      writes.push(args.data);
      Object.assign(row, args.data);
      return { count: 1 };
    },
  },
  workflowTransition: {
    create: async ({ data }: { data: Record<string, unknown> }) => {
      txCreates++;
      transitions.push(data);
      return data;
    },
  },
};

const mergedAt = '2026-12-03T00:00:00Z';
const pr = (state: string, at: string | null, number = 7) => ({
  number,
  state,
  mergedAt: at,
  baseRefName: 'develop',
});

/** Dependencies whose PR read returns `remote` (a function may mutate the row first). */
function deps(remote: unknown, overrides: Record<string, unknown> = {}): Deps {
  return {
    // The outer client has no task/transition tables: writes must go through the tx.
    db: { $transaction: async (fn: (client: typeof tx) => unknown) => fn(tx) },
    readMergeState: async (cwd: string, prNumber: number, repository?: string) => {
      reads.push([cwd, prNumber, repository]);
      return typeof remote === 'function' ? await remote() : remote;
    },
    readRemoteRepo: async () => null,
    directoryExists: (path: string) => path === '/work' || path === '/theme',
    complete: async (
      _db: unknown,
      _taskId: number,
      mode: string,
      write: (client: typeof tx, at: Date) => Promise<{ count: number }>,
    ) => {
      completionModes.push(mode);
      return (await write(tx, new Date())).count > 0;
    },
    ...overrides,
  } as unknown as Deps;
}

/** Builds the loaded task row and makes the fake DB row match it. */
function makeTask(patch: Record<string, unknown> = {}): Task {
  const task = {
    id: 10,
    title: 'PR #7 の競合を解消',
    githubPrId: 7,
    status: 'todo',
    workflowStatus: 'draft',
    workingDirectory: '/work',
    theme: { repositoryUrl: 'https://github.com/Owner/Repo.git', workingDirectory: '/theme' },
    ...patch,
  };
  row = { ...task };
  return task as unknown as Task;
}

beforeEach(() => {
  writes = [];
  transitions = [];
  txCreates = 0;
  reads = [];
  completionModes = [];
});

describe('closeSettledConflictPrTask — merged', () => {
  test('completes the task and records the reason in the transition', async () => {
    const result = await closeSettledConflictPrTask(
      makeTask(),
      'draft',
      deps(pr('MERGED', mergedAt)),
    );
    expect(result).toMatchObject({ success: true, role: 'researcher', status: 'completed' });
    expect(result?.skipped).toBeUndefined();
    expect(row).toMatchObject({ status: 'done', workflowStatus: 'completed' });
    expect(row.completedAt).toBeInstanceOf(Date);
    expect(completionModes).toEqual(['recovery']);
    expect(reads).toEqual([['/work', 7, 'github.com/owner/repo']]);
    expect(txCreates).toBe(1);
    expect(transitions[0]).toMatchObject({
      taskId: 10,
      fromStatus: 'draft',
      toStatus: 'completed',
      actor: 'system',
      cause: 'conflict_pr_merged',
    });
    expect(JSON.parse(String(transitions[0].metadata))).toEqual({
      reason: '相手の PR がマージ済み',
      prNumber: 7,
      repository: 'github.com/owner/repo',
      mergedAt,
      previousTaskStatus: 'todo',
    });
  });

  test('completes a task whose workflowStatus is still null', async () => {
    const task = makeTask({ workflowStatus: null });
    const result = await closeSettledConflictPrTask(task, 'draft', deps(pr('MERGED', mergedAt)));
    expect(result).toMatchObject({ success: true, status: 'completed' });
    expect(row.status).toBe('done');
  });

  test.each(['research_done', 'plan_approved', 'in_progress'] as const)(
    'also settles before the phase that starts at %s',
    async (workflowStatus) => {
      const task = makeTask({ status: 'in-progress', workflowStatus });
      await closeSettledConflictPrTask(task, workflowStatus, deps(pr('MERGED', mergedAt)));
      expect(row.status).toBe('done');
    },
  );

  test('a second call on the already completed task does nothing', async () => {
    const d = deps(pr('MERGED', mergedAt));
    await closeSettledConflictPrTask(makeTask(), 'draft', d);
    const again = await closeSettledConflictPrTask(row as unknown as Task, 'completed', d);
    expect(again).toBeNull();
    expect(transitions).toHaveLength(1);
    expect(reads).toHaveLength(1);
  });
});

describe('closeSettledConflictPrTask — closed without merge', () => {
  test('cancels the task, leaves completedAt unset and records the transition', async () => {
    const result = await closeSettledConflictPrTask(makeTask(), 'draft', deps(pr('CLOSED', null)));
    expect(result).toMatchObject({ success: false, role: 'researcher', status: 'draft' });
    expect(row.status).toBe('cancelled');
    expect(writes[0]).not.toHaveProperty('completedAt');
    expect(writes[0]).not.toHaveProperty('workflowStatus');
    expect(completionModes).toEqual([]);
    expect(transitions[0]).toMatchObject({
      fromStatus: 'draft',
      toStatus: 'draft',
      cause: 'conflict_pr_closed',
    });
    expect(JSON.parse(String(transitions[0].metadata)).reason).toBe(
      '相手の PR が close 済み（未マージ）',
    );
  });

  test('the returned reason is a non-runnable skip, so the queue cancels', async () => {
    const result = await closeSettledConflictPrTask(makeTask(), 'draft', deps(pr('CLOSED', null)));
    expect(isNonRunnableTaskSkip(result?.error)).toBe(true);
  });
});

describe('closeSettledConflictPrTask — runs as before', () => {
  const expectUntouched = (result: unknown) => {
    expect(result).toBeNull();
    expect(writes).toEqual([]);
    expect(transitions).toEqual([]);
  };

  test.each([
    ['OPEN', pr('OPEN', null)],
    ['unreadable', null],
    ['another number', pr('MERGED', mergedAt, 8)],
    ['MERGED without mergedAt', pr('MERGED', null)],
    ['MERGED with an unparseable mergedAt', pr('MERGED', 'soon')],
    ['CLOSED with a mergedAt', pr('CLOSED', mergedAt)],
  ])('%s PR state', async (_label, remote) => {
    expectUntouched(await closeSettledConflictPrTask(makeTask(), 'draft', deps(remote)));
  });

  test('a throwing PR read', async () => {
    const failing = () => {
      throw new Error('gh down');
    };
    expectUntouched(await closeSettledConflictPrTask(makeTask(), 'draft', deps(failing)));
  });

  test.each([
    ['no githubPrId', { githubPrId: null }],
    ['another githubPrId', { githubPrId: 8 }],
    ['an unrelated title', { title: 'PR #7 を確認' }],
    ['an empty title', { title: '' }],
    ['a done task', { status: 'done' }],
    ['a cancelled task', { status: 'cancelled' }],
    ['a blocked task', { status: 'blocked' }],
  ])('%s never reaches GitHub', async (_label, patch) => {
    const d = deps(pr('MERGED', mergedAt));
    expectUntouched(await closeSettledConflictPrTask(makeTask(patch), 'draft', d));
    expect(reads).toEqual([]);
  });

  test.each(['plan_created', 'awaiting_question', 'verify_done', 'completed'] as const)(
    'workflow status %s never reaches GitHub',
    async (status) => {
      const task = makeTask({ workflowStatus: status });
      const d = deps(pr('MERGED', mergedAt));
      expectUntouched(await closeSettledConflictPrTask(task, status, d));
      expect(reads).toEqual([]);
    },
  );
});

describe('closeSettledConflictPrTask — repository resolution', () => {
  const remoteRepo = { owner: 'o', repo: 'r' };

  test('an unparseable repository URL does not fall back to the git remote', async () => {
    const task = makeTask({
      theme: { repositoryUrl: 'https://example.com/x', workingDirectory: '/theme' },
    });
    const d = deps(pr('MERGED', mergedAt), { readRemoteRepo: async () => remoteRepo });
    expect(await closeSettledConflictPrTask(task, 'draft', d)).toBeNull();
    expect(reads).toEqual([]);
  });

  test('without a URL the existing working directory remote is used', async () => {
    const task = makeTask({
      workingDirectory: '/gone',
      theme: { repositoryUrl: null, workingDirectory: '/theme' },
    });
    const d = deps(pr('MERGED', mergedAt), { readRemoteRepo: async () => remoteRepo });
    await closeSettledConflictPrTask(task, 'draft', d);
    expect(reads).toEqual([['/theme', 7, 'github.com/o/r']]);
  });

  test.each([
    ['no directory exists', { workingDirectory: null, theme: null }, async () => remoteRepo],
    ['the remote is not GitHub', { theme: null }, async () => null],
    [
      'reading the remote throws',
      { theme: null },
      async () => {
        throw new Error('git failed');
      },
    ],
  ])('%s: no GitHub call, no write', async (_label, patch, readRemoteRepo) => {
    const d = deps(pr('MERGED', mergedAt), { readRemoteRepo });
    expect(await closeSettledConflictPrTask(makeTask(patch), 'draft', d)).toBeNull();
    expect(reads).toEqual([]);
    expect(writes).toEqual([]);
  });
});

describe('closeSettledConflictPrTask — races and write failures', () => {
  test.each([
    ['MERGED', pr('MERGED', mergedAt)],
    ['CLOSED', pr('CLOSED', null)],
  ])('%s: a status change during the read is not overwritten', async (_label, remote) => {
    const task = makeTask();
    const interrupt = () => {
      row.status = 'blocked';
      return remote;
    };
    const result = await closeSettledConflictPrTask(task, 'draft', deps(interrupt));
    expect(result).toMatchObject({ success: true, skipped: true, status: 'draft' });
    expect(row.status).toBe('blocked');
    expect(writes).toEqual([]);
    expect(transitions).toEqual([]);
  });

  test('a DB failure propagates instead of letting the agent start', async () => {
    const d = deps(pr('CLOSED', null), {
      db: {
        $transaction: async () => {
          throw new Error('database is locked');
        },
      },
    });
    await expect(closeSettledConflictPrTask(makeTask(), 'draft', d)).rejects.toThrow(
      'database is locked',
    );
  });
});
