/**
 * requirement-intake-theme-trigger.test
 *
 * Drives the intake's production entries against an in-memory DB; job, deps and route are real.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { Elysia } from 'elysia';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { CompletedTaskRow } from './requirement-intake-completion-watch';

const DOC = [
  '# 機能要件',
  '- [F-01] ログイン',
  '  出力: セッション',
  '# 受け入れ基準',
  '- [F-01] Given 未ログイン When 認証 Then セッションが作られる',
  '# 画面導線',
  '- [F-01] /login のログインボタンを押す → セッションが作られる',
  '# 前提と未決事項',
  '- 同時接続数は未確認。暫定100人とする（決める人: PO）',
].join('\n');

const HOUR = 60 * 60 * 1000;
const MIN = 60 * 1000;

type Row = CompletedTaskRow & { themeId: number; title: string; status: string };
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'intake-trigger-'));
let themes: Array<{ id: number; workingDirectory: string; runtimeConfigJson: string }> = [];
let tasks: Row[] = [];
let disabled: number[] = [];
let reads: string[] = [];
let fail = { read: false, overrides: false, themeCreate: false };
let nextId = 1000;
// Held open by the overlap tests so both entries are in flight at once.
let createGate = Promise.resolve();
let creating = 0;

/** A theme with its own folder; `doc: false` leaves docs/requirements.md out. */
function addTheme(id: number, { doc = true } = {}) {
  const dir = path.join(root, `theme-${id}-${nextId++}`);
  fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), '{}');
  if (doc) fs.writeFileSync(path.join(dir, 'docs', 'requirements.md'), DOC);
  themes.push({ id, workingDirectory: dir, runtimeConfigJson: '{}' });
  return dir;
}

function addTask(themeId: number, status: string, completedAt: Date | null = new Date()) {
  const row = { id: nextId++, themeId, title: `task ${nextId}`, status, completedAt };
  tasks.push({ ...row, updatedAt: completedAt ?? new Date() });
}

const prisma = {
  theme: {
    findMany: async ({ where }: any) =>
      themes.filter(
        (t) =>
          (typeof where.id !== 'number' || t.id === where.id) && !where.id?.notIn?.includes(t.id),
      ),
    create: async ({ data }: any) => {
      if (fail.themeCreate) throw new Error('create failed');
      themes.push({ id: 7, workingDirectory: data.workingDirectory, runtimeConfigJson: '' });
      return { id: 7 };
    },
  },
  category: {
    findUnique: async () => ({ id: 1, name: '開発', mode: 'development' }),
    findFirst: async () => null,
    count: async () => 1,
  },
  themeBacklogSchedule: {
    findMany: async () => {
      if (fail.overrides) throw new Error('overrides unreadable');
      return disabled.map((themeId) => ({ themeId }));
    },
  },
  task: {
    findMany: async ({ where }: any) =>
      where.status === 'done'
        ? tasks.filter(
            (t) =>
              where.themeId.in.includes(t.themeId) &&
              t.status === 'done' &&
              t.updatedAt >= where.updatedAt.gte,
          )
        : tasks.filter((t) => t.themeId === where.themeId),
    count: async ({ where }: any) =>
      tasks.filter((t) => t.themeId === where.themeId && where.status.in.includes(t.status)).length,
  },
};

const noop = async () => {};
const noopLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
const stub = (names: string[]) => Object.fromEntries(names.map((n) => [n, noop]));
const realChildProcess = await import('child_process');
mock.module('child_process', () => ({ ...realChildProcess, execSync: () => Buffer.from('') }));
mock.module('../../config/logger', () => ({
  getBackendLogFilePath: () => '/tmp/backend.log',
  logger: noopLogger,
  createLogger: () => noopLogger,
}));
mock.module('../../config/database', () => ({
  ensureDatabaseConnection: noop,
  prisma,
}));
mock.module('../task/task-mutations', () => ({
  TASK_FULL_INCLUDE: {},
  createTask: async (_db: unknown, input: { themeId: number; title: string; status: string }) => {
    creating++;
    await createGate;
    const row = { ...input, id: nextId++, completedAt: null, updatedAt: new Date() };
    tasks.push(row);
    return row;
  },
  finishSplitTaskCreation: noop,
  updateTask: noop,
}));
mock.module('./requirements-document-reader', () => ({
  MAX_REQUIREMENTS_BYTES: 512 * 1024,
  readRequirementsFile: async (dir: string) => {
    reads.push(dir);
    if (fail.read) throw new Error('read failed');
    return DOC;
  },
  readDesignFile: async () => null,
  readProjectDoc: async () => null,
  hasProjectRootFile: async () => true,
}));
mock.module('./requirement-intake-outcome', () => ({
  isSilentStall: () => false,
  describeIntakeOutcome: () => '',
  reportIntakeOutcome: async () => false,
}));
mock.module('../organization/scaffold-check-runner', () => ({
  runScaffoldCheck: async () => ({ version: 1, status: 'passed', startedAt: 1, steps: [] }),
}));

// The daily entry, taken before the warm-up stubs below replace the scheduler module.
const { runBacklogJobNow } = await import('./backlog-scheduler');

// Warm-up steps around the reconciler step, for the boot wiring test.
let companion: (() => Promise<unknown>) | undefined;
mock.module('../workflow/workflow-reconciler', () => ({
  startWorkflowReconciler: (fn: () => Promise<unknown>) => {
    companion = fn;
  },
}));
mock.module('../system/startup-after-ready', () => stub(['completeWarmupThenSweep']));
mock.module('../system/startup-backfills', () => stub(['runStartupBackfills']));
mock.module('../core/orchestrator-instance', () => ({ workerManager: { initialize: noop } }));
mock.module('../workflow/ai-orchestra', () => ({
  AIOrchestra: { getInstance: () => ({ recoverOnStartup: noop }) },
}));
mock.module('../workflow/auto-merge-watcher', () => ({
  AutoMergeWatcher: { getInstance: () => ({ start: noop }) },
}));
mock.module('../workflow/workflow-legacy-migrator', () => stub(['migrateLegacyWorkflowFiles']));
mock.module('../../src/services/behavior-scheduler', () => ({
  BehaviorScheduler: { start: noop },
}));
mock.module('../memory', () => stub(['initializeMemorySystem']));
mock.module('../supervision', () => stub(['startSupervisionHeartbeatScheduler']));
mock.module('../supervision/decision-inbox-service', () => stub(['startDecisionInboxScheduler']));
mock.module('../supervision/shadow/shadow-scheduler', () => stub(['startShadowAnswerScheduler']));
mock.module('../agents/worker-health/worker-health-alert-service', () =>
  stub(['startWorkerHealthAlertScheduler']),
);
mock.module('./auto-restart-merged-code', () => stub(['startAutoRestartMergedCodeScheduler']));
mock.module('./backlog-scheduler', () => stub(['startBacklogScheduler']));
mock.module('./decision-trace-consistency-scheduler', () =>
  stub(['startDecisionTraceConsistencyScheduler']),
);
mock.module('./i18n-integrity-scheduler', () => stub(['startI18nIntegrityScheduler']));
mock.module('./issue-task-scheduler', () => stub(['startIssueTaskScheduler']));
mock.module('./worktree-cleanup-scheduler', () => stub(['startWorktreeCleanupScheduler']));
mock.module('../system/backup-scheduler', () => stub(['startBackupScheduler']));
mock.module('../system/cpu-usage-monitor', () => stub(['startCpuUsageMonitorIfEnabled']));
mock.module('../system/event-loop-lag-watchdog', () => ({
  startEventLoopLagWatchdog: () => {},
  markEventLoopSection: () => () => {},
}));
mock.module('../system/resource-telemetry', () => stub(['startResourceTelemetryIfEnabled']));
mock.module('../workflow/workflow-queue', () => ({
  WorkflowQueueService: { getInstance: () => ({ getMaxConcurrency: () => 1 }) },
}));
mock.module('../communication/home-state/home-state-watcher', () =>
  stub(['startHomeStateWatcher']),
);
mock.module('../assistant/preferences/preference-scheduler', () =>
  stub(['startPreferenceCandidateScheduler']),
);
mock.module('../notes/jobs/notes-jobs', () => ({ startNotesJobs: () => {} }));
mock.module('../agents/verification/runtime-smoke/worktree-server-registry', () =>
  stub(['recoverRuntimeServerRegistry']),
);

const { themesRoutes } = await import('../../routes/organization/themes');
const { errorHandler } = await import('../../middleware/error-handler');
const app = new Elysia().use(errorHandler).use(themesRoutes);
const { themeSetupRoute } = await import('../../routes/organization/theme-setup-route');
const setupApp = new Elysia({ prefix: '/themes' }).use(errorHandler).use(themeSetupRoute);

beforeEach(() => {
  themes = [];
  tasks = [];
  disabled = [];
  reads = [];
  createGate = Promise.resolve();
  creating = 0;
  fail = { read: false, overrides: false, themeCreate: false };
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

/** Poll instead of sleeping: the intake after the response is fire-and-forget. */
async function waitFor(done: () => boolean, ms = 5000): Promise<boolean> {
  const end = Date.now() + ms;
  while (!done() && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
  return done();
}

const settle = () => new Promise((r) => setTimeout(r, 100));

function postSetup(appName: string, entry: { handle: typeof app.handle } = app) {
  return entry.handle(
    new Request('http://localhost/themes/setup-from-claude-md', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        appName,
        claudeMd: '# demo',
        requirements: DOC,
        basePath: root,
        categoryId: 1,
      }),
    }),
  );
}

describe('場面1: POST /themes/setup-from-claude-md', () => {
  test.each([
    ['themes.ts', app, 'new-app'],
    ['theme-setup-route.ts', setupApp, 'route-app'],
  ])('テーマ作成の成功で、そのテーマだけを起票する（%s）', async (_name, entry, appName) => {
    const other = addTheme(1);
    const res = await postSetup(appName, entry);
    expect(res.status).toBe(200);
    expect(await waitFor(() => tasks.length > 0)).toBe(true);
    expect(tasks.every((t) => t.themeId === 7)).toBe(true);
    expect(reads).toEqual([path.join(root, appName)]);
    // runRequirementIntakeJob with its default argument is not restricted to one theme.
    reads = [];
    const { runRequirementIntakeJob } = await import('./requirement-intake-job');
    await runRequirementIntakeJob();
    expect(reads).toEqual([other, path.join(root, appName)]);
  });

  test('テーマ作成が失敗したら起票しない', async () => {
    addTheme(1);
    fail.themeCreate = true;
    const res = await postSetup('failed-app');
    expect(res.status).not.toBe(200);
    await settle();
    expect(reads).toEqual([]);
    expect(tasks).toEqual([]);
  });

  test('起票が例外でもテーマ作成は成功する', async () => {
    fail.overrides = true;
    const res = await postSetup('throwing-app');
    expect(res.status).toBe(200);
    await settle();
    expect(fs.existsSync(path.join(root, 'throwing-app', 'docs', 'requirements.md'))).toBe(true);
  });
});

async function bootCompanion() {
  if (!companion) {
    const { startWarmupUnlessRecovering } = await import('../system/startup-warmup');
    startWarmupUnlessRecovering();
    await waitFor(() => companion !== undefined);
  }
  expect(companion).toBeDefined();
  return companion!;
}

describe('場面2: 起動の配線から走る完了の検知', () => {
  test('起動の配線から、onTaskCompleted を通らない done を起票する', async () => {
    const target = addTheme(1);
    addTheme(2);
    const run = await bootCompanion();
    // A bare status write, as the reconciler and recovery paths do.
    addTask(1, 'done');
    await run();
    expect(tasks.filter((t) => t.status === 'todo').map((t) => t.themeId)).toEqual([1]);
    expect(reads).toEqual([target]);
  });

  test('requirements.md が無いテーマは起票しない', async () => {
    addTheme(3, { doc: false });
    addTask(3, 'done');
    await (
      await bootCompanion()
    )();
    expect(reads).toEqual([]);
    expect(tasks).toHaveLength(1);
  });

  test('完了が無い周回は文書を読まない', async () => {
    addTheme(4);
    await (
      await bootCompanion()
    )();
    expect(reads).toEqual([]);
  });

  test('取り消しとブロックは起票しない', async () => {
    addTheme(5);
    addTask(5, 'cancelled');
    addTask(5, 'blocked');
    await (
      await bootCompanion()
    )();
    expect(reads).toEqual([]);
  });

  test('起票が例外でも完了の周回は失敗しない', async () => {
    addTheme(6);
    addTask(6, 'done');
    fail.read = true;
    await expect((await bootCompanion())()).resolves.toBeUndefined();
    expect(reads).toHaveLength(1);
    expect(tasks.map((t) => t.status)).toEqual(['done']);
  });

  test('起票を無効にしたテーマは読まない', async () => {
    addTheme(8);
    addTask(8, 'done');
    disabled = [8];
    await (
      await bootCompanion()
    )();
    const { runRequirementIntakeForTheme } = await import('./requirement-intake-theme-trigger');
    expect(await runRequirementIntakeForTheme(8)).toBeNull();
    expect(reads).toEqual([]);
  });
});

describe('直列化: backlog-scheduler.ts の requirement_intake と重なる起票', () => {
  test.each([
    ['テーマ作成', async () => void (await postSetup('overlap-app', setupApp))],
    [
      '完了の検知',
      async () => {
        addTheme(9);
        addTask(9, 'done');
        void (await bootCompanion())();
      },
    ],
  ])('定時の起票と重なっても二重に起票しない（%s）', async (_name, enter) => {
    let release = () => {};
    createGate = new Promise<void>((r) => (release = r));
    await enter();
    expect(await waitFor(() => creating === 1)).toBe(true);
    const daily = runBacklogJobNow('requirement_intake', undefined, { source: 'scheduled' });
    await settle();
    release();
    await daily;
    const titles = tasks.filter((t) => t.status === 'todo').map((t) => t.title);
    expect(titles.length).toBeGreaterThan(0);
    expect(new Set(titles).size).toBe(titles.length);
  });
});

describe('完了の走査', () => {
  const T0 = Date.parse('2026-12-18T00:00:00Z');

  async function makeWatch(outcome: () => unknown = () => null) {
    const { createCompletionWatch } = await import('./requirement-intake-completion-watch');
    const state = {
      now: T0,
      rows: [] as Array<{ id: number; themeId: number; completedAt: Date | null; updatedAt: Date }>,
      runs: [] as number[],
      queries: [] as Date[],
      failQuery: false,
    };
    const watch = createCompletionWatch({
      now: () => state.now,
      listThemes: async () => [{ id: 1, workingDirectory: 'p' }],
      listDoneTasks: async (_ids, since) => {
        state.queries.push(since);
        if (state.failQuery) throw new Error('query failed');
        return state.rows.filter((r) => r.updatedAt >= since);
      },
      hasRequirementsDocument: () => true,
      runIntake: async (themeId) => {
        state.runs.push(themeId);
        return outcome() as never;
      },
    });
    const done = (id: number, at: number, completed = true) =>
      state.rows.push({
        id,
        themeId: 1,
        completedAt: completed ? new Date(at) : null,
        updatedAt: new Date(at),
      });
    const passAt = async (ms: number) => {
      state.now = T0 + ms;
      await watch.pass();
    };
    return { state, watch, done, passAt };
  }

  test('起動時は24時間前を境に拾う', async () => {
    const a = await makeWatch();
    a.done(1, T0 - 24 * HOUR);
    await a.passAt(0);
    expect(a.state.runs).toEqual([1]);
    expect(a.state.queries[0]).toEqual(new Date(T0 - 24 * HOUR));

    const b = await makeWatch();
    b.done(1, T0 - 24 * HOUR - 1);
    // An old completion touched again today is not a completion.
    b.state.rows.push({
      id: 2,
      themeId: 1,
      completedAt: new Date(T0 - 48 * HOUR),
      updatedAt: new Date(T0),
    });
    await b.passAt(0);
    expect(b.state.runs).toEqual([]);
  });

  test('completedAt の無い done も拾う', async () => {
    const w = await makeWatch();
    w.done(1, T0, false);
    await w.passAt(0);
    expect(w.state.runs).toEqual([1]);
  });

  test('同じ完了は1回だけ扱う', async () => {
    const w = await makeWatch();
    w.done(1, T0);
    await w.passAt(0);
    await w.passAt(MIN);
    expect(w.state.queries[1]).toEqual(new Date(T0 - 2 * MIN));
    expect(w.state.runs).toEqual([1]);
  });

  test('問い合わせ失敗の後の周回で拾う', async () => {
    const w = await makeWatch();
    await w.passAt(0);
    w.done(1, T0 + MIN);
    w.state.failQuery = true;
    await w.passAt(10 * MIN);
    w.state.failQuery = false;
    await w.passAt(20 * MIN);
    expect(w.state.queries[2]).toEqual(w.state.queries[1]);
    expect(w.state.runs).toEqual([1]);
  });

  test('実行中の周回には重ねない', async () => {
    let release = () => {};
    const gate = new Promise<null>((r) => (release = () => r(null)));
    const w = await makeWatch(() => gate);
    w.done(1, T0);
    const first = w.watch.pass();
    await waitFor(() => w.state.runs.length === 1);
    await w.watch.pass();
    expect(w.state.queries).toHaveLength(1);
    release();
    await first;
  });

  const pending = () => ({ themeId: 1, kind: 'environment_pending', filed: 0, setupDone: true });

  test('再試行は期日まで読まない', async () => {
    const w = await makeWatch(pending);
    w.done(1, T0);
    await w.passAt(0);
    await w.passAt(5 * MIN - 1);
    expect(w.state.runs).toHaveLength(1);
    await w.passAt(5 * MIN);
    expect(w.state.runs).toHaveLength(2);
    // A new completion tries at once and restarts the delays.
    w.done(2, T0 + 6 * MIN);
    await w.passAt(6 * MIN);
    await w.passAt(11 * MIN);
    expect(w.state.runs).toHaveLength(4);
  });

  test('再試行は6回でやめる', async () => {
    const w = await makeWatch(pending);
    w.done(1, T0);
    for (let minute = 0; minute <= 600; minute++) await w.passAt(minute * MIN);
    expect(w.state.runs).toHaveLength(7);
  });
});
