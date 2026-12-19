/**
 * issue-task-sync fetch tests: the default (production) dependencies, with only the gh process,
 * the DB client and the notifier faked, so the real issue listing and task lookup run.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import * as childProcess from 'node:child_process';

const TASK_LABEL = 'rapitas:task';
const REPO_URL = 'https://github.com/acme/repo';
const DAY_MS = 86_400_000;

interface Row {
  number: number;
  title: string;
  body: string;
  labels: Array<{ name: string }>;
  updatedAt: string;
}

let openIssues: Row[] = [];
let listLimits: number[] = [];
/** 1-based index of the `issue list` call that fails; 0 = none. */
let failingListCall = 0;
let listOverride: string | null = null;
let tasks: Array<{ id: number; status: string; description: string }> = [];
let createdDescriptions: string[] = [];
let orSizes: number[] = [];
/** 1-based index of the task-state query that fails; 0 = none. */
let failingStateQuery = 0;
let notes: Array<{ title: string; message: string }> = [];

type ExecCallback = (err: Error | null, out?: { stdout: string; stderr: string }) => void;

mock.module('node:child_process', () => ({
  ...childProcess,
  execFile: (_file: string, args: string[], _opts: unknown, cb: ExecCallback) => {
    const done = (stdout: string) => cb(null, { stdout, stderr: '' });
    if (args[0] === 'repo') return done(`${REPO_URL}\n`);
    const limit = Number(args[args.indexOf('--limit') + 1]);
    listLimits.push(limit);
    if (listLimits.length === failingListCall) return cb(new Error('Command timed out'));
    return done(listOverride ?? JSON.stringify(openIssues.slice(0, limit)));
  },
}));

type Where = { description: { startsWith: string } };
const startsWith = (w: Where) => (t: { description: string }) =>
  t.description.startsWith(w.description.startsWith);

mock.module('../../config/database', () => ({
  ensureDatabaseConnection: async () => {},
  prisma: {
    task: {
      findMany: async ({ where }: { where: { OR: Where[] } }) => {
        orSizes.push(where.OR.length);
        if (orSizes.length === failingStateQuery) throw new Error('db down');
        return tasks.filter((t) => where.OR.some((w) => startsWith(w)(t)));
      },
      findFirst: async ({ where }: { where: Where }) => tasks.find(startsWith(where)) ?? null,
      create: async ({ data }: { data: { description: string; status: string } }) => {
        const task = { id: tasks.length + 1, status: data.status, description: data.description };
        tasks.push(task);
        createdDescriptions.push(data.description);
        return task;
      },
    },
    themeAutoRun: { findMany: async () => [{ themeId: 7 }] },
    theme: { findMany: async () => [{ id: 7, repositoryUrl: REPO_URL }] },
    // A recorded notification counts as this week's review, like the stored row would.
    notification: { findFirst: async () => (notes.length > 0 ? { id: 1 } : null) },
  },
}));

mock.module('../communication/notification-service', () => ({
  createNotification: async (n: { title: string; message: string }) => {
    notes.push(n);
  },
}));

const { syncIssuesToTasks } = await import('./issue-task-sync');
const { startIssueTaskScheduler, stopIssueTaskScheduler } =
  await import('../scheduling/issue-task-scheduler');
const { issueMarker } = await import('./issue-task-body');

const issue = (n: number, labels: string[] = ['bug'], ageDays = 0): Row => ({
  number: n,
  title: `題名${n}`,
  body: '本文',
  labels: labels.map((name) => ({ name })),
  updatedAt: new Date(Date.now() - ageDays * DAY_MS).toISOString(),
});
const issues = (count: number): Row[] => Array.from({ length: count }, (_, i) => issue(i + 1));
const filed = () => createdDescriptions.map((d) => d.split('\n')[0]);

beforeEach(() => {
  openIssues = [];
  listLimits = [];
  failingListCall = 0;
  listOverride = null;
  tasks = [];
  createdDescriptions = [];
  orSizes = [];
  failingStateQuery = 0;
  notes = [];
});

describe('fetch', () => {
  test('fetch: zero issues does nothing', async () => {
    const r = await syncIssuesToTasks();
    expect(r).toEqual({ created: [], reviewSent: false });
    expect(listLimits).toEqual([200]);
    expect(orSizes).toEqual([]);
    expect(createdDescriptions).toEqual([]);
    expect(notes).toEqual([]);
  });

  test('fetch: 199 issues needs one call', async () => {
    openIssues = issues(199);
    await syncIssuesToTasks();
    expect(listLimits).toEqual([200]);
    expect(orSizes).toEqual([199]);
  });

  test('fetch: exactly 200 issues asks once more', async () => {
    openIssues = issues(200);
    await syncIssuesToTasks();
    expect(listLimits).toEqual([200, 400]);
    expect(orSizes).toEqual([200]);
  });

  test('fetch: labeled issue 201 is filed', async () => {
    openIssues = [...issues(200), issue(201, [TASK_LABEL])];
    const r = await syncIssuesToTasks();
    expect(r.created).toEqual([201]);
    expect(filed()).toEqual([issueMarker(201)]);
  });

  test('fetch: stale issue beyond 200 is listed', async () => {
    openIssues = [...issues(200), issue(201, [], 20)];
    const r = await syncIssuesToTasks();
    expect(r.reviewSent).toBe(true);
    expect(notes).toHaveLength(1);
    expect(notes[0]?.message).toBe('#201 題名201 / 経過 20 日 / タスクなし');
  });

  test('fetch: 401 issues keeps doubling', async () => {
    openIssues = [...issues(400), issue(401, [TASK_LABEL])];
    const r = await syncIssuesToTasks();
    expect(listLimits).toEqual([200, 400, 800]);
    expect(r.created).toEqual([401]);
  });

  test('fetch: exactly 400 issues asks up to 800', async () => {
    openIssues = issues(400);
    await syncIssuesToTasks();
    expect(listLimits).toEqual([200, 400, 800]);
    expect(orSizes).toEqual([200, 200]);
  });

  test('fetch: second run does not re-send the list', async () => {
    openIssues = [...issues(200), issue(201, [], 20)];
    expect((await syncIssuesToTasks()).reviewSent).toBe(true);
    expect((await syncIssuesToTasks()).reviewSent).toBe(false);
    expect(notes).toHaveLength(1);
  });

  test('fetch: failed second state query files nothing', async () => {
    openIssues = [issue(1, [TASK_LABEL]), issue(2, [], 20), ...issues(201).slice(2)];
    failingStateQuery = 2;
    await expect(syncIssuesToTasks()).rejects.toThrow('db down');
    expect(createdDescriptions).toEqual([]);
    expect(notes).toEqual([]);
  });

  test('fetch: task states span the chunk boundary', async () => {
    openIssues = [...issues(199), issue(200, [TASK_LABEL]), issue(201, [TASK_LABEL])];
    tasks = [200, 201].map((n) => ({ id: n, status: 'todo', description: issueMarker(n) }));
    const r = await syncIssuesToTasks();
    expect(r.created).toEqual([]);
    expect(createdDescriptions).toEqual([]);
    expect(orSizes).toEqual([200, 1]);
  });

  test('fetch: failed refetch does nothing', async () => {
    openIssues = [issue(1, [TASK_LABEL]), issue(2, [], 20), ...issues(201).slice(2)];
    failingListCall = 2;
    const r = await syncIssuesToTasks();
    expect(r.skipped).toContain('Command timed out');
    expect(createdDescriptions).toEqual([]);
    expect(notes).toEqual([]);
  });

  test('fetch: non-array output does nothing', async () => {
    listOverride = '{"message":"unexpected"}';
    const r = await syncIssuesToTasks();
    expect(r.skipped).toContain('not an array');
    expect(listLimits).toEqual([200]);
    expect(createdDescriptions).toEqual([]);
    expect(notes).toEqual([]);
  });
});

describe('scheduler', () => {
  test('scheduler: default deps file issue 201', async () => {
    openIssues = [...issues(200), issue(201, [TASK_LABEL])];
    startIssueTaskScheduler();
    try {
      const deadline = Date.now() + 2_000;
      while (createdDescriptions.length === 0 && Date.now() < deadline) await Bun.sleep(5);
    } finally {
      stopIssueTaskScheduler();
    }
    expect(filed()).toEqual([issueMarker(201)]);
    expect(orSizes).toEqual([200, 1]);
  });
});
