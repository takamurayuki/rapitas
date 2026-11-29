/** SQLite の実キュー・runner と、使い捨て Git worktree で枠の引き継ぎを確認する。 */
import { afterAll, beforeEach, expect, mock, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '../../../../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../../../../src/generated/sqlite-init-sql';
import type { ItemLoopDeps } from '../../../workflow-runner-item-loop';
import type { QueueItem } from '../../../workflow-queue.types';
import type { WorkflowAdvanceResult, WorkflowRole, WorkflowStatus } from '../../../workflow-types';

const dir = mkdtempSync(join(tmpdir(), 'rapitas-ci-dispatch-'));
const dbPath = join(dir, 'test.db');
const init = new Database(dbPath);
init.exec(SQLITE_INIT_SQL);
init.close();
const db = new PrismaClient({
  datasources: { db: { url: `file:${dbPath}` } },
  transactionOptions: { maxWait: 15_000, timeout: 20_000 },
});
const cycleEvents: string[] = [];
const calls: Array<{ id: number; phase: string; cwd?: string }> = [];
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

mock.module('../../../../../config/database', () => ({ prisma: db }));
const config = await import('../../../../../config');
mock.module('../../../../../config', () => ({ ...config, prisma: db }));
mock.module('../../../../observability', () => ({
  logCycleEvent: (name: string) => cycleEvents.push(name),
}));
const restartWait = await import('../../../../scheduling/auto-restart-merged-code/restart-wait');
mock.module('../../../../scheduling/auto-restart-merged-code/restart-wait', () => ({
  ...restartWait,
  isRestartWaitActive: () => false,
}));
const baseDir = (dir: string) => join(dir, 'fixture-base-snapshot');
mock.module('../../../investigation-base-snapshot', () => ({
  resolveInvestigationWorkDir: async (repo: string) => baseDir(repo),
}));

const { WorkflowQueueService } = await import('../../../workflow-queue');
const { runItemPhaseLoop } = await import('../../../workflow-runner-item-loop');
const { resolveExecutionWorkdir } = await import('../../../workflow-cli-executor-worktree');
const { enqueueAutoRunCiRepair, checkThemeRepairBeforeSelection } =
  await import('../ci-repair-admission');
const { yieldOf } = await import('../ci-repair-handoff');
const queue = WorkflowQueueService.getInstance();

afterAll(async () => {
  await db.$disconnect();
  const actual = realpathSync(dir);
  const temp = realpathSync(tmpdir());
  if (actual.toLowerCase().startsWith(temp.toLowerCase() + '\\') || actual.startsWith(temp + '/'))
    rmSync(dir, { recursive: true, force: true });
});

beforeEach(async () => {
  cycleEvents.length = 0;
  calls.length = 0;
  queue.setMaxConcurrency(1);
  await db.agentSession.deleteMany();
  await db.developerModeConfig.deleteMany();
  await db.workflowQueueItem.deleteMany();
  await db.workflowTransition.deleteMany();
  await db.themeAutoRun.deleteMany();
  await db.task.deleteMany();
  await db.theme.deleteMany();
}, 30_000);

async function seed(phase: WorkflowStatus, repo: string) {
  const { id: themeId } = await db.theme.create({
    data: { name: '境界の検証', workingDirectory: repo },
  });
  const a = await db.task.create({
    data: { themeId, title: '修正 A', status: 'in-progress', workflowStatus: 'verify_done' },
  });
  const b = await db.task.create({
    data: { themeId, title: '実行中 B', status: 'in-progress', workflowStatus: phase },
  });
  const c = await db.task.create({ data: { themeId, title: '通常候補 C', status: 'todo' } });
  await db.themeAutoRun.create({
    data: { themeId, enabled: true, status: 'running', currentTaskId: b.id },
  });
  const waiting = await queue.enqueue({ taskId: b.id, themeId });
  const acquired = await queue.dequeue();
  expect(acquired?.id).toBe(waiting.id);
  return { a: a.id, b: b.id, c: c.id, item: acquired!, themeId };
}

type Event = { type: string; taskId: number; executionId: number };
const listeners = new Set<(event: Event) => void>();
const createWorktree = mock(async () => {
  throw new Error('既存 worktree の再作成');
});

async function dispatch(
  id: number,
  currentStatus: WorkflowStatus,
  role: WorkflowRole,
): Promise<WorkflowAdvanceResult> {
  const task = await db.task.findUniqueOrThrow({ where: { id }, include: { theme: true } });
  const result = await resolveExecutionWorkdir({
    taskId: id,
    taskWithTheme: task as never,
    transition: { role } as never,
    orchestrator: {
      createWorktree,
      addEventListener: (fn: (event: Event) => void) => listeners.add(fn),
      removeEventListener: (fn: (event: Event) => void) => listeners.delete(fn),
    } as never,
  });
  if (result.abort) return result.abort;
  calls.push({ id, phase: currentStatus, cwd: result.effectiveWorkDir });
  for (const listener of listeners)
    listener({ type: 'execution_started', taskId: id, executionId: 1 });
  return { success: true, skipped: true, role, status: currentStatus };
}

async function run(
  item: QueueItem,
  advanceWorkflow: (id: number) => Promise<WorkflowAdvanceResult>,
) {
  const deps = {
    queue,
    orchestrator: { advanceWorkflow },
    broadcastItemUpdate: () => {},
    logPhaseTransition: async () => {},
  } as unknown as ItemLoopDeps;
  await runItemPhaseLoop(
    deps,
    item,
    { currentPhase: item.currentPhase } as never,
    new AbortController(),
  );
}

async function round(
  fixture: Awaited<ReturnType<typeof seed>>,
  phase: WorkflowStatus,
  next: WorkflowStatus,
  retry = false,
) {
  const { a, b, c, item, themeId } = fixture;
  await run(item, async (id) => {
    expect(id).toBe(b);
    calls.push({ id, phase });
    expect(
      await enqueueAutoRunCiRepair(db as never, a, themeId, 'plan_approved', 1, { attempt: 1 }),
    ).toBe('queued');
    await queue.enqueue({ taskId: c, themeId, priority: 90 });
    expect(await checkThemeRepairBeforeSelection(db as never, themeId)).toBe(true);
    expect(await queue.dequeue()).toBeNull();
    expect(await db.workflowQueueItem.findUnique({ where: { id: item.id } })).toMatchObject({
      status: 'running',
    });
    if (retry)
      return { success: false, role: 'planner', status: phase, error: '一時的な計画担当の失敗' };
    await db.task.update({ where: { id }, data: { workflowStatus: next } });
    return { success: true, role: 'researcher', status: next };
  });
  if (retry) {
    const before = await db.workflowQueueItem.findUnique({ where: { id: item.id } });
    await db.$executeRaw`CREATE TRIGGER reject_repair_slot AFTER UPDATE OF currentTaskId ON ThemeAutoRun
      BEGIN UPDATE ThemeAutoRun SET currentTaskId = OLD.currentTaskId WHERE id = NEW.id; END`;
    try {
      expect(await queue.dequeue()).toBeNull();
      expect(await db.workflowQueueItem.findUnique({ where: { id: item.id } })).toEqual(before);
      expect(cycleEvents).not.toContain('task.preempted_for_ci_repair');
    } finally {
      await db.$executeRaw`DROP TRIGGER reject_repair_slot`;
    }
  }
  const repair = await queue.dequeue();
  expect(repair?.taskId).toBe(a);
  const head = async () => (await db.themeAutoRun.findFirst({ where: { themeId } }))?.currentTaskId;
  expect(await head()).toBe(a);
  const parked = await db.workflowQueueItem.findUniqueOrThrow({ where: { id: item.id } });
  expect(yieldOf(parked as never)).toMatchObject({ state: 'parked', phase: next });
  expect(parked.retryCount).toBe(retry ? 1 : 0);
  await run(repair!, async (id) => {
    calls.push({ id, phase: 'plan_approved' });
    await db.task.update({ where: { id }, data: { workflowStatus: 'in_progress' } });
    return { success: true, role: 'implementer', status: 'in_progress' };
  });
  const resumed = await queue.dequeue();
  expect(resumed?.id).toBe(item.id);
  expect(await head()).toBe(b);
  return resumed!;
}

test('再試行可能な失敗の後は修正を先に実行し、同じ計画段階を再開する', async () => {
  const fixture = await seed('research_done', dir);
  const resumed = await round(fixture, 'research_done', 'research_done', true);
  await run(resumed, (id) => dispatch(id, 'research_done', 'planner'));
  expect(calls.map((call) => call.id)).toEqual([fixture.b, fixture.a, fixture.b]);
  expect(calls.at(-1)).toMatchObject({ phase: 'research_done', cwd: baseDir(dir) });
}, 30_000);

test('同じ修正試行を同時に受け付けても遷移と項目は1件ずつになる', async () => {
  const { a, themeId } = await seed('research_done', dir);
  const enqueue = () =>
    enqueueAutoRunCiRepair(db as never, a, themeId, 'plan_approved', 1, { attempt: 1 });
  expect(await Promise.all([enqueue(), enqueue()])).toEqual(['queued', 'queued']);
  expect(await db.workflowTransition.count({ where: { taskId: a, cause: 'ci_repair' } })).toBe(1);
  expect(await db.workflowQueueItem.count({ where: { taskId: a, status: 'queued' } })).toBe(1);
}, 30_000);

test('修正遷移を照会できない間は通常項目も取得せず、復旧後に修正を先に取得する', async () => {
  const { a, c, item, themeId } = await seed('research_done', dir);
  await queue.updateStatus(item.id, 'completed');
  await db.themeAutoRun.updateMany({ where: { themeId }, data: { currentTaskId: null } });
  await enqueueAutoRunCiRepair(db as never, a, themeId, 'plan_approved', 1, { attempt: 1 });
  const normal = await queue.enqueue({ taskId: c, themeId, priority: 90 });

  await db.$executeRaw`ALTER TABLE "WorkflowTransition" RENAME TO "UnavailableTransition"`;
  try {
    expect(await queue.dequeue()).toBeNull();
    expect(await db.workflowQueueItem.findUnique({ where: { id: normal.id } })).toMatchObject({
      status: 'queued',
      startedAt: null,
    });
  } finally {
    await db.$executeRaw`ALTER TABLE "UnavailableTransition" RENAME TO "WorkflowTransition"`;
  }
  expect((await queue.dequeue())?.taskId).toBe(a);
  expect((await db.themeAutoRun.findFirst({ where: { themeId } }))?.currentTaskId).toBe(a);
}, 30_000);

test.each([
  ['draft', 'research_done', 'planner'],
  ['research_done', 'draft', 'researcher'],
] as const)(
  '%s の自然境界で保留し、専用 worktree のない %s を既存の場所から再開する',
  async (phase, next, role) => {
    const fixture = await seed(phase, dir);
    const resumed = await round(fixture, phase, next);
    await run(resumed, (id) => dispatch(id, next, role));
    expect(calls.map((call) => call.id)).toEqual([fixture.b, fixture.a, fixture.b]);
    expect(calls.at(-1)).toMatchObject({ phase: next, cwd: baseDir(dir) });
    expect(createWorktree).not.toHaveBeenCalled();
    expect(cycleEvents.filter((event) => event === 'task.resumed_after_ci_repair')).toHaveLength(1);
  },
  30_000,
);

test.each(['一致', 'ブランチ変更', '場所の消失'] as const)(
  '保存した worktree の実パスと現在ブランチを照合する（%s）',
  async (state) => {
    const repo = mkdtempSync(join(dir, 'repo-'));
    git(repo, 'init', '-b', 'develop');
    writeFileSync(join(repo, 'tracked.txt'), 'base\n');
    git(repo, 'add', 'tracked.txt');
    git(
      repo,
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.invalid',
      'commit',
      '-m',
      'base',
    );
    const wt = join(repo, 'tree');
    git(repo, 'worktree', 'add', '-b', 'test-worktree', wt);
    writeFileSync(join(wt, 'tracked.txt'), 'staged\n');
    git(wt, 'add', 'tracked.txt');
    writeFileSync(join(wt, 'tracked.txt'), 'unstaged\n');
    writeFileSync(join(wt, 'untracked.txt'), 'retained\n');
    const fixtures = await seed('plan_approved', repo);
    const config = await db.developerModeConfig.create({ data: { taskId: fixtures.b } });
    await db.agentSession.create({
      data: { configId: config.id, worktreePath: wt, branchName: 'test-worktree' },
    });
    const diff = () => [
      git(wt, 'diff', '--cached'),
      git(wt, 'diff'),
      git(wt, 'ls-files', '--others', '--exclude-standard'),
    ];
    const before = diff();
    const resumed = await round(fixtures, 'plan_approved', 'in_progress');
    if (state === 'ブランチ変更') git(wt, 'branch', '-m', 'different-branch');
    const movedPath = join(repo, 'tree-moved');
    if (state === '場所の消失') renameSync(wt, movedPath);
    await run(resumed, (id) => dispatch(id, 'in_progress', 'verifier'));
    if (state === '場所の消失') renameSync(movedPath, wt);
    const dispatched = state === '一致';
    expect(calls).toHaveLength(dispatched ? 3 : 2);
    if (dispatched) expect(calls.at(-1)?.cwd).toBe(realpathSync(wt));
    expect(diff()).toEqual(before);
    expect(createWorktree).not.toHaveBeenCalled();
    expect(cycleEvents.filter((event) => event === 'task.resumed_after_ci_repair')).toHaveLength(
      dispatched ? 1 : 0,
    );
  },
  60_000,
);
