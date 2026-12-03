/**
 * decision-slot-release.sqlite.test
 *
 * Task 1595, real SQLite, end to end: a task that came to wait on a human between its selection
 * and its dequeue gives back the theme slot and the global slot, never starts, lets another theme
 * be selected at a global limit of 1, and is selected and dequeued again once the decision is gone.
 *
 * The modules added by the task are imported inside the tests on purpose: against the previous
 * code each case must fail on its assertion, not on loading this file.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '../../../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../../../src/generated/sqlite-init-sql';

delete process.env.AUTO_RUN_GLOBAL_MAX_CONCURRENCY;
const dir = mkdtempSync(join(tmpdir(), 'rapitas-decision-slot-'));
const dbPath = join(dir, 'test.db');
const init = new Database(dbPath);
init.exec(SQLITE_INIT_SQL);
init.close();
const db = new PrismaClient({ datasources: { db: { url: `file:${dbPath}` } } });

const cycle: Array<[string, Record<string, unknown>]> = [];
const logger = { info() {}, debug() {}, warn() {}, error() {} };
mock.module('../../../../config/database', () => ({
  prisma: db,
  ensureDatabaseConnection: async () => {},
}));
mock.module('../../../../config/logger', () => ({
  getBackendLogFilePath: () => '/tmp/backend.log',
  logger,
  createLogger: () => logger,
}));
const realConfig = await import('../../../../config');
mock.module('../../../../config', () => ({
  ...realConfig,
  prisma: db,
  createLogger: () => logger,
}));
mock.module('../../../observability', () => ({
  logCycleEvent: (e: string, p: Record<string, unknown>) => cycle.push([e, p]),
  getCycleLogFilePath: () => '',
}));
const realPromoter = await import('../backlog-task-promoter');
mock.module('../backlog-task-promoter', () => ({
  ...realPromoter,
  promoteBacklogForTheme: async () => 0,
}));
// The live system's restart-wait state lives on disk; the dequeue gate must not read it here.
mock.module('../../../scheduling/auto-restart-merged-code/restart-wait', () => ({
  isRestartWaitActive: () => false,
  getRestartWaitStartedAt: () => null,
  resetRestartWaitCache: () => {},
  endRestartWait: () => {},
  expireRestartWaitIfStale: () => false,
  tickRestartWait: async () => {},
}));

// The real limit, count, selection and dry-point handling; a hit becomes the theme's head.
mock.module('../auto-run-advance-select', () => ({
  selectAndEnqueueNextTask: (_p: unknown, themeId: number) => select(themeId),
}));

async function select(themeId: number): Promise<number | null> {
  const { selectNextTask } = await import('../auto-run-selection');
  const { countGlobalActiveSlots } = await import('../parallel/global-active-slots');
  const { resolveAutoRunMaxConcurrency } = await import('../auto-run-concurrency');
  const { collectHeadSkipIds, handleNoWorkFound } = await import('../tick/head-selection-outcome');
  const active = await countGlobalActiveSlots(db as never);
  if (active >= (await resolveAutoRunMaxConcurrency(db as never)).limit) return null;
  const skip = await collectHeadSkipIds(db as never, themeId);
  const result = await selectNextTask(db as never, themeId, 'priority', skip, active);
  if (!result.found) {
    if (result.reason === 'all_done' || result.reason === 'all_blocked') {
      await handleNoWorkFound(db as never, themeId, result.reason === 'all_blocked');
    }
    return null;
  }
  const open = await db.workflowQueueItem.count({
    where: { taskId: result.taskId, status: 'queued' },
  });
  if (open === 0) {
    await db.workflowQueueItem.create({
      data: { taskId: result.taskId, themeId, status: 'queued', currentPhase: 'research' },
    });
  }
  await db.themeAutoRun.updateMany({ where: { themeId }, data: { currentTaskId: result.taskId } });
  return result.taskId;
}

const { advanceActiveTask } = await import('../auto-run-advance-active');
const { countGlobalActiveSlots } = await import('../parallel/global-active-slots');
const { parseParkResult } = await import('../parallel/parked-mark');
const { tryDequeueCandidate } = await import('../../queue-dequeue-candidate');

afterAll(async () => {
  await db.$disconnect();
  rmSync(dir, { recursive: true, force: true });
});

let themeId = 0;
let otherThemeId = 0;
let aId = 0;
let bId = 0;
let aItem = 0;

async function createTheme(name: string): Promise<number> {
  const data = { name, isDevelopment: true, workingDirectory: `/${name}` };
  return (await db.theme.create({ data })).id;
}

beforeEach(async () => {
  cycle.length = 0;
  await db.notification.deleteMany();
  await db.workflowFile.deleteMany();
  await db.workflowQueueItem.deleteMany();
  await db.workflowTransition.deleteMany();
  await db.themeAutoRun.deleteMany();
  await db.userSettings.deleteMany();
  await db.task.deleteMany();
  await db.theme.deleteMany();
  await db.userSettings.create({ data: { autoRunMaxConcurrency: 1 } });
  themeId = await createTheme('one');
  otherThemeId = await createTheme('two');
  aId = (await db.task.create({ data: { title: 'A', themeId, status: 'todo' } })).id;
  bId = (await db.task.create({ data: { title: 'B', themeId: otherThemeId, status: 'todo' } })).id;
  aItem = (
    await db.workflowQueueItem.create({
      data: { taskId: aId, themeId, status: 'queued', currentPhase: 'research' },
    })
  ).id;
  await db.themeAutoRun.create({
    data: { themeId, enabled: true, status: 'running', currentTaskId: aId },
  });
  await db.themeAutoRun.create({
    data: { themeId: otherThemeId, enabled: true, status: 'running' },
  });
});

const tick = (taskId = aId) =>
  advanceActiveTask(
    db as never,
    themeId,
    taskId,
    'priority',
    1,
    new Date().toISOString(),
    new Map(),
  );
const item = () => db.workflowQueueItem.findUniqueOrThrow({ where: { id: aItem } });
const theme = () => db.themeAutoRun.findFirstOrThrow({ where: { themeId } });
const slots = () => countGlobalActiveSlots(db as never);
const markKind = async () => parseParkResult((await item()).result)?.kind;
const dequeue = async () => tryDequeueCandidate(await item(), 3);
const updateA = (data: Record<string, unknown>) => db.task.update({ where: { id: aId }, data });
const exclude = () => updateA({ autoRunExcluded: true });
const started = async () =>
  (await db.workflowQueueItem.count({ where: { taskId: aId, status: 'running' } })) +
  (await db.agentExecution.count({ where: { session: { config: { taskId: aId } } } }));
const causes = (cause: string) => cycle.filter(([, p]) => p.cause === cause);

async function releaseDirectly(hooks: Record<string, unknown>): Promise<boolean> {
  const { releaseAwaitingDecisionSlot } = await import('../auto-run-release-awaiting-decision');
  return releaseAwaitingDecisionSlot(
    db as never,
    themeId,
    aId,
    'priority',
    1,
    new Map(),
    hooks as never,
  );
}

const question = [
  '# Q',
  '',
  '```json:options',
  JSON.stringify({
    questions: [
      {
        id: 'Q1',
        summary: 's',
        options: [
          { key: 'A', label: 'a', consequence: 'c', requiresOperatorAction: true },
          { key: 'B', label: 'b', consequence: 'c' },
        ],
        freeTextRequired: false,
        freeTextReason: null,
        recommended: 'B',
        recommendedReason: 'r',
      },
    ],
  }),
  '```',
].join('\n');

/** Each kind of human wait: how it appears and how a human clears it. */
const waits: Array<[string, () => Promise<unknown>, () => Promise<unknown>]> = [
  ['autoRunExcluded', exclude, () => updateA({ autoRunExcluded: false })],
  [
    'gated question',
    async () => {
      await db.workflowFile.create({
        data: { taskId: aId, fileType: 'question', content: question, sha256: 'q', sizeBytes: 1 },
      });
      await updateA({ workflowStatus: 'awaiting_question' });
    },
    () => updateA({ workflowStatus: 'draft' }),
  ],
  ['[Security] title', () => updateA({ title: '[Security] A' }), () => updateA({ title: 'A' })],
  [
    'cost halt',
    () => updateA({ haltReason: 'budget_cost_exceeded' }),
    () => updateA({ haltReason: null }),
  ],
];

describe.each(waits)('判断待ち: %s', (_name, appear, clear) => {
  test('見回りの前は枠を占め、後はテーマと全体の枠を返して一度も始まらない', async () => {
    await appear();
    expect(await slots()).toBe(1);
    expect((await theme()).currentTaskId).toBe(aId);
    expect(await dequeue()).toBeNull();
    expect(await select(otherThemeId)).toBeNull();

    await tick();
    expect((await theme()).currentTaskId).toBeNull();
    expect(await markKind()).toBe('decision');
    expect(await slots()).toBe(0);
    expect(await dequeue()).toBeNull();
    expect(await started()).toBe(0);
    // Global limit 1: the other theme can now use the slot.
    expect(await select(otherThemeId)).toBe(bId);
  });

  test('判断が残る間は選ばれず、解消後は選ばれて取り出せる', async () => {
    await appear();
    await tick();
    expect(await select(themeId)).toBeNull();
    expect(await select(themeId)).toBeNull();
    expect(await markKind()).toBe('decision');
    expect((await theme()).status).toBe('running');

    await clear();
    expect(await select(themeId)).toBe(aId);
    expect((await item()).result).toBeNull();
    expect(await dequeue()).not.toBeNull();
  });
});

describe('idle', () => {
  test('判断待ちの印があるテーマは running のまま待つ', async () => {
    await exclude();
    await tick();
    expect((await theme()).status).toBe('running');
    expect(causes('all_done_backlog_empty')).toHaveLength(0);
  });

  test('判断待ちの印がないテーマは従来どおり idle になる', async () => {
    await db.workflowQueueItem.deleteMany();
    await updateA({ status: 'done' });
    await db.themeAutoRun.updateMany({ where: { themeId }, data: { currentTaskId: null } });
    await select(themeId);
    expect((await theme()).status).toBe('idle');
  });

  test('印の付いたタスクが終わっていれば idle になる', async () => {
    await exclude();
    await tick();
    await updateA({ status: 'done' });
    await select(themeId);
    expect((await theme()).status).toBe('idle');
  });

  test('印が読めなければ idle を書かせず、モデルの無いクライアントは印なしとする', async () => {
    const { hasDecisionParkedWork } = await import('../parallel/decision-wait');
    const failing = {
      workflowQueueItem: {
        findMany: async () => {
          throw new Error('db down');
        },
      },
    };
    expect(await hasDecisionParkedWork(failing as never, themeId)).toBe(true);
    expect(await hasDecisionParkedWork({} as never, themeId)).toBe(false);
    expect(await hasDecisionParkedWork(db as never, themeId)).toBe(false);
  });
});

describe('枠を動かさない場合', () => {
  const untouched = async () => {
    expect((await item()).status).toBe('queued');
    expect((await theme()).currentTaskId).toBe(aId);
  };

  test('判断待ちでないタスクは変わらない', async () => {
    await tick();
    await untouched();
    expect((await item()).result).toBeNull();
  });

  test('判定が例外なら枠を保持する', async () => {
    const handled = await releaseDirectly({
      decisionPending: async () => {
        throw new Error('gh down');
      },
    });
    expect(handled).toBe(false);
    await untouched();
    expect((await item()).result).toBeNull();
  });

  test('実行中のエージェントがあれば印を書かない', async () => {
    await exclude();
    const config = await db.developerModeConfig.create({ data: { taskId: aId } });
    const session = await db.agentSession.create({ data: { configId: config.id } });
    await db.agentExecution.create({
      data: { sessionId: session.id, command: 'x', status: 'running' },
    });
    await tick();
    await untouched();
    expect((await item()).result).toBeNull();
  });

  test.each([
    ['サブタスク', () => updateA({ parentId: bId })],
    ['ワークフロー無効', () => updateA({ workflowDisabled: true })],
    [
      'verify_done の in-progress',
      () => updateA({ status: 'in-progress', workflowStatus: 'verify_done' }),
    ],
  ])('選定が拾い直せないタスク（%s）には印を書かない', async (_n, arrange) => {
    await exclude();
    await arrange();
    expect(await releaseDirectly({})).toBe(false);
    expect((await item()).result).toBeNull();
  });

  test('CI 修正の受付情報を持つ項目は枠を保持し、記録は1件', async () => {
    const result = '{"ciRepairAdmission":{}}';
    await db.workflowQueueItem.update({ where: { id: aItem }, data: { result } });
    await exclude();
    await tick();
    await tick();
    await untouched();
    expect((await item()).result).toBe(result);
    expect(causes('decision_wait_unparkable')).toHaveLength(1);
  });

  test('判定の間に取り出された項目には印を書かない', async () => {
    const handled = await releaseDirectly({
      decisionPending: async () => {
        await db.workflowQueueItem.update({ where: { id: aItem }, data: { status: 'running' } });
        return true;
      },
    });
    expect(handled).toBe(false);
    expect((await item()).status).toBe('running');
    expect((await item()).result).toBeNull();
    expect((await theme()).currentTaskId).toBe(aId);
  });
});

describe('印付けと解放の間で落ちた場合', () => {
  const crash = async () => {
    await exclude();
    await expect(
      releaseDirectly({
        afterPark: async () => {
          throw new Error('process died after the park');
        },
      }),
    ).rejects.toThrow('process died');
    expect(await markKind()).toBe('decision');
    expect((await theme()).currentTaskId).toBe(aId);
  };

  test('次の見回りで枠を返す', async () => {
    await crash();
    await tick();
    expect((await theme()).currentTaskId).toBeNull();
    expect(await markKind()).toBe('decision');
  });

  test('判断が解消していれば、枠を持ったまま取り直す', async () => {
    await crash();
    await updateA({ autoRunExcluded: false });
    await tick();
    expect((await theme()).currentTaskId).toBe(aId);
    expect((await item()).result).toBeNull();
    expect(await dequeue()).not.toBeNull();
  });

  test('解放を2回呼んでも解放の記録は1件', async () => {
    await exclude();
    await tick();
    await tick();
    expect(causes('decision_wait_slot_released')).toHaveLength(1);
  });
});

describe('解除判定の読み取り', () => {
  test('判定が例外なら待ち続ける', async () => {
    await exclude();
    await tick();
    const { isParkedItemStillHeld, readParkedItems } = await import('../parallel/parked-item');
    const [parked] = await readParkedItems(db as never, [aId]);
    const held = await isParkedItemStillHeld(db as never, parked!, {
      decisionPending: async () => {
        throw new Error('gh down');
      },
    } as never);
    expect(held).toBe(true);
  });
});

describe('同伴タスク', () => {
  test('同伴だけが枠を離れ、先頭は変わらない', async () => {
    await db.themeAutoRun.updateMany({
      where: { themeId },
      data: {
        currentTaskId: bId,
        companionTasksJson: JSON.stringify([{ taskId: aId, since: Date.now() }]),
      },
    });
    await exclude();
    await tick();
    const row = await theme();
    expect(row.currentTaskId).toBe(bId);
    expect(row.companionTasksJson ?? '').not.toContain(`"taskId":${aId}`);
    expect(await markKind()).toBe('decision');
  });
});
