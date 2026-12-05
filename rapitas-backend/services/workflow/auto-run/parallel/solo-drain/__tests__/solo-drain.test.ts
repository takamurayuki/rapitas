/**
 * solo-drain.test
 *
 * Task 1777 case table: a task whose change cannot run beside anything (scope
 * `any`) and has been refused for 30 minutes stops new work on the repository
 * and starts alone once the running tasks end. Before that, selection behaves
 * as it always did. Cause names are written as strings on purpose, so the
 * table fails on behaviour (not on a missing export) without the feature.
 */
import { beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import type { PrismaClient } from '../../../../../../generated/prisma-postgres';
import { buildScopeOverlapContext } from '../../../auto-run-advance-scope';
import type { SelectionResult } from '../../../auto-run-selection-types';
import {
  resetSelectionReuse,
  selectWithReuse,
} from '../../../selection-reuse/selection-reuse-cache';
import { noOpponentReuseContext } from '../../../selection-reuse/selection-reuse-types';
import { buildParkResult, isParkedResult, type ParkMark } from '../../parked-mark';
import {
  ANY_FILE,
  MIN,
  OTHER_FILE,
  RUNNING_FILE,
  T0,
  planOf,
  seedWait,
  select,
  soloDb,
  task,
  waitRows,
  type FakeItem,
  type FakeTask,
  type SoloDb,
  type SoloDbOptions,
} from './solo-drain.test-support';

// The latest-transition readers of case 16 use the module-level client.
let current: SoloDb | null = null;
const shared = new Proxy({}, { get: (_t, key) => (current?.prisma as never)?.[key] });
const database = await import('../../../../../../config/database');
mock.module('../../../../../../config/database', () => ({ ...database, prisma: shared }));
const config = await import('../../../../../../config');
mock.module('../../../../../../config', () => ({ ...config, prisma: shared }));

let readers: {
  pendingRepairs: typeof import('../../../ci-wait/ci-repair-admission').pendingRepairs;
  hasFreshVerificationStop: typeof import('../../../../publish/verification-stop-record').hasFreshVerificationStop;
  writeBlocked: typeof import('../../../../blocked-task-write').writeBlockedTaskWithReason;
  respondToIntent: typeof import('../../../../../ai/copilot-intent-responder').respondToIntent;
};
beforeAll(async () => {
  readers = {
    pendingRepairs: (await import('../../../ci-wait/ci-repair-admission')).pendingRepairs,
    hasFreshVerificationStop: (await import('../../../../publish/verification-stop-record'))
      .hasFreshVerificationStop,
    writeBlocked: (await import('../../../../blocked-task-write')).writeBlockedTaskWithReason,
    respondToIntent: (await import('../../../../../ai/copilot-intent-responder')).respondToIntent,
  };
});

// The env overrides would replace the limits the fake settings give.
beforeEach(() => {
  delete process.env.AUTO_RUN_GLOBAL_MAX_CONCURRENCY;
  delete process.env.AUTO_RUN_THEME_MAX_CONCURRENCY;
});

const running = (over: Partial<FakeTask> = {}) =>
  task(7, { status: 'in-progress', plan: planOf(RUNNING_FILE), ...over });
const anyTask = (over: Partial<FakeTask> = {}) =>
  task(20, { priority: 'low', plan: planOf(ANY_FILE), ...over });
const other = (over: Partial<FakeTask> = {}) =>
  task(21, { priority: 'high', plan: planOf(OTHER_FILE), ...over });

/** Theme 1 with task 7 running unless overridden. */
const world = (over: Partial<SoloDbOptions> = {}) =>
  soloDb({ tasks: [running(), anyTask(), other()], heads: { 1: 7 }, ...over });
/** The same candidates with nothing running. */
const drained = (over: Partial<SoloDbOptions> = {}) =>
  world({ tasks: [anyTask(), other()], heads: {}, ...over });

const parked = (kind: ParkMark['kind'], over: Partial<ParkMark> = {}): FakeItem => ({
  id: 200,
  taskId: 20,
  themeId: 1,
  status: 'queued',
  priority: 50,
  result: buildParkResult({
    kind,
    peerTaskIds: kind === 'recheck' ? [7] : [],
    peerPrNumbers: kind === 'overlap' ? [99] : [],
    files: [],
    since: new Date(T0).toISOString(),
    until: null,
    reason: 'waiting',
    ...over,
  }),
});

/** Unfinished task of an unrelated theme, for the textual-dependency rows. */
const prerequisite = () => task(99, { themeId: 9 });

const picked = (result: SelectionResult) => (result.found ? result.taskId : null);
const reasons = (result: SelectionResult) => [
  ...new Set((result.rejected ?? []).map((r) => r.reason)),
];

describe('shorter than 30 minutes — other tasks go first as before', () => {
  test('case 1: 29m59s with a running task → the higher-priority candidate is chosen', async () => {
    const db = world();
    seedWait(db, 20);
    expect(picked(await select(db, 1, 30 * MIN - 1000))).toBe(21);
  });

  test('case 2: refused by conflict while another passes → the wait starts', async () => {
    const db = world({ tasks: [running(), anyTask({ priority: 'urgent' }), other()] });
    const result = await select(db, 1, 0);
    expect(picked(result)).toBe(21);
    expect(reasons(result)).toContain('conflict_prone_file');
    expect(waitRows(db, 20)).toEqual(['started']);
    expect(db.transitions[0]!.createdAt.getTime()).toBe(T0);
  });

  test('case 3: never judged because an earlier candidate passed → the wait starts', async () => {
    const db = world();
    const result = await select(db, 1, 0);
    expect(picked(result)).toBe(21);
    expect(result.rejected ?? []).toEqual([]);
    expect(waitRows(db, 20)).toEqual(['started']);
  });

  test('case 3: nothing running — judged against the task chosen this time', async () => {
    const db = drained();
    expect(picked(await select(db, 1, 0))).toBe(21);
    expect(waitRows(db, 20)).toEqual(['started']);
  });

  test('a second selection does not write a second row', async () => {
    const db = world();
    await select(db, 1, 0);
    await select(db, 1, MIN);
    expect(waitRows(db, 20)).toEqual(['started']);
  });
});

describe('30 minutes or longer — no new task, then the waiting task alone', () => {
  test.each([30 * MIN, 31 * MIN])('case 4: waited %i ms with a running task', async (at) => {
    const db = world();
    seedWait(db, 20);
    const result = await select(db, 1, at);
    expect(result).toMatchObject({ found: false, reason: 'parallel_conflict' });
    expect(reasons(result)).toEqual(['solo_wait_drain']);
    expect(waitRows(db, 20)).toEqual(['started']);
  });

  test('case 5: nothing running → the waiting task beats a higher priority', async () => {
    const db = drained();
    seedWait(db, 20);
    expect(picked(await select(db, 1, 31 * MIN))).toBe(20);
    // `ended` is written only once the task is seen in the running set.
    expect(waitRows(db, 20)).toEqual(['started']);
  });

  test('case 6: a re-check mark is released and the re-check is written', async () => {
    const db = drained({ items: [parked('recheck')] });
    seedWait(db, 20);
    expect(picked(await select(db, 1, 31 * MIN))).toBe(20);
    expect(isParkedResult(db.items[0]!.result)).toBe(false);
    expect(db.transitions.some((t) => t.cause === 'parallel_recheck_pending')).toBe(true);
  });

  test.each([
    ['with a running task', { 1: 7 }],
    ['with nothing running', {}],
  ])('case 7: a held overlap mark %s ends the wait', async (_name, heads) => {
    const db = world({ heads, items: [parked('overlap')], openPrs: [99] });
    seedWait(db, 20);
    expect(picked(await select(db, 1, 31 * MIN))).toBe(21);
    expect(waitRows(db, 20)).toEqual(['started', 'ended:unstartable']);
  });

  test('case 8: after the PR closes, a new refusal starts a new clock', async () => {
    const db = world({ items: [parked('overlap')], openPrs: [99] });
    seedWait(db, 20);
    await select(db, 1, 31 * MIN);
    db.openPrs.length = 0;
    await select(db, 1, 32 * MIN);
    expect(waitRows(db, 20)).toEqual(['started', 'ended:unstartable', 'started']);
    expect(db.transitions.at(-1)!.createdAt.getTime()).toBe(T0 + 32 * MIN);
  });

  test('case 9: another theme of the repository selects nothing', async () => {
    const db = drained({ tasks: [anyTask(), other({ id: 30, themeId: 2 })] });
    seedWait(db, 20);
    const result = await select(db, 2, 31 * MIN);
    expect(result).toMatchObject({ found: false, reason: 'parallel_conflict' });
    expect(reasons(result)).toEqual(['solo_wait_drain']);
  });

  test.each([
    ['blocked', { status: 'blocked' }],
    ['awaiting a question', { workflowStatus: 'awaiting_question' }],
    ['excluded from auto-run', { autoRunExcluded: true }],
    ['awaiting plan approval', { workflowStatus: 'plan_created' }],
    ['halted', { haltReason: 'budget' }],
    ['waiting for a prerequisite', { unmetDependency: true }],
    ['naming an unfinished prerequisite', { description: 'タスク 99 の完了後に実施' }],
  ])('case 10: a target %s ends the wait and selection goes on', async (_name, over) => {
    const db = world({ tasks: [running(), anyTask(over), other(), prerequisite()] });
    seedWait(db, 20);
    expect(picked(await select(db, 1, 31 * MIN))).toBe(21);
    expect(waitRows(db, 20)).toEqual(['started', 'ended:unstartable']);
  });

  test('case 10: a stopped theme ends the wait for the other themes', async () => {
    const db = drained({
      tasks: [anyTask(), other({ id: 30, themeId: 2 })],
      themeStatus: { 1: 'idle' },
    });
    seedWait(db, 20);
    expect(picked(await select(db, 2, 31 * MIN))).toBe(30);
    expect(waitRows(db, 20)).toEqual(['started', 'ended:unstartable']);
  });

  test('a plan that no longer touches an any-scoped file ends the wait', async () => {
    const db = world({
      tasks: [running(), anyTask({ plan: planOf('rapitas-backend/services/x/y.ts') }), other()],
    });
    seedWait(db, 20);
    expect(picked(await select(db, 1, 31 * MIN))).toBe(21);
    expect(waitRows(db, 20)).toEqual(['started', 'ended:not_any']);
  });

  test('case 11: the target started → the wait ends and a planless task still enters', async () => {
    const db = world({
      tasks: [anyTask({ status: 'in-progress' }), other({ plan: null, workflowStatus: 'draft' })],
      heads: { 1: 20 },
    });
    seedWait(db, 20);
    expect(picked(await select(db, 1, 31 * MIN))).toBe(21);
    expect(waitRows(db, 20)).toEqual(['started', 'ended:started']);
  });

  test('the oldest of two overdue waits goes first; the smaller id breaks a tie', async () => {
    const second = task(19, { priority: 'low', plan: planOf('rapitas-backend/package.json') });
    const older = drained({ tasks: [anyTask(), second, other()] });
    seedWait(older, 19, MIN);
    seedWait(older, 20, 0);
    expect(picked(await select(older, 1, 40 * MIN))).toBe(20);

    const tie = drained({ tasks: [anyTask(), second, other()] });
    seedWait(tie, 20);
    seedWait(tie, 19);
    expect(picked(await select(tie, 1, 40 * MIN))).toBe(19);
  });

  test('a duplicated started row keeps the first clock', async () => {
    const db = world();
    seedWait(db, 20, 0);
    seedWait(db, 20, 20 * MIN);
    expect(reasons(await select(db, 1, 30 * MIN))).toEqual(['solo_wait_drain']);
  });
});

describe('what is never counted', () => {
  test.each([
    ['a dependency refusal', { description: 'タスク 99 の完了後に実施' }, {}],
    ['a candidate that is not any-scoped', { plan: planOf(RUNNING_FILE) }, {}],
    ['a global limit of 1', {}, { globalLimit: 1 }],
    [
      'a task holding a CI repair item',
      {},
      { items: [{ ...parked('recheck'), priority: 60, result: null }] },
    ],
  ])('case 12: %s writes no started row', async (_name, over, options) => {
    const db = world({
      tasks: [running(), anyTask({ priority: 'urgent', ...over }), other(), prerequisite()],
      ...options,
    });
    await select(db, 1, 0);
    expect(waitRows(db, 20)).toEqual([]);
  });
});

test('a per-theme limit of 1 does not compare against the same theme’s pick', async () => {
  const db = drained({ perThemeLimit: 1 });
  expect(picked(await select(db, 1, 0))).toBe(21);
  expect(waitRows(db, 20)).toEqual([]);
});

test('a failed wait write keeps the selection that was made', async () => {
  const db = world();
  db.prisma.workflowTransition.create = async () => {
    throw new Error('db down');
  };
  expect(picked(await select(db, 1, 0))).toBe(21);
});

describe('a wait that cannot be served is released', () => {
  const twoThemes = () => drained({ tasks: [anyTask(), other({ id: 30, themeId: 2 })] });

  test('case 13: five minutes of other themes with nothing running', async () => {
    const db = twoThemes();
    seedWait(db, 20);
    for (let s = 0; s < 300; s += 50) {
      expect(picked(await select(db, 2, 31 * MIN + s * 1000))).toBeNull();
    }
    expect(picked(await select(db, 2, 36 * MIN))).toBe(30);
    expect(waitRows(db, 20)).toEqual(['started', 'ended:drained_not_started']);
  });

  test('case 13: a gap longer than 60s restarts the five minutes', async () => {
    const db = twoThemes();
    seedWait(db, 20);
    await select(db, 2, 31 * MIN);
    expect(picked(await select(db, 2, 37 * MIN))).toBeNull();
    expect(waitRows(db, 20)).toEqual(['started']);
  });

  test('case 14: a running task in a paused theme that cannot advance', async () => {
    const db = world({
      tasks: [running({ themeId: 2 }), anyTask(), other()],
      heads: { 2: 7 },
      themeStatus: { 2: 'paused' },
    });
    seedWait(db, 20);
    expect(picked(await select(db, 1, 31 * MIN))).toBe(21);
    expect(waitRows(db, 20)).toContain('ended:blocker_stalled');
  });

  test('case 14: a paused theme whose queue item still runs keeps the wait', async () => {
    const db = world({
      tasks: [running({ themeId: 2 }), anyTask(), other()],
      heads: { 2: 7 },
      themeStatus: { 2: 'paused' },
      items: [{ id: 70, taskId: 7, themeId: 2, status: 'running', priority: 50, result: null }],
    });
    seedWait(db, 20);
    expect(reasons(await select(db, 1, 31 * MIN))).toEqual(['solo_wait_drain']);
  });

  test('a target the one-task walk refuses (open PR during a CI wait)', async () => {
    const db = drained();
    seedWait(db, 20);
    const scope = {
      openPrFiles: [ANY_FILE],
      strict: true,
      getPlanFiles: async (id: number) => (id === 20 ? [ANY_FILE] : [OTHER_FILE]),
    } as Awaited<ReturnType<typeof buildScopeOverlapContext>>;
    expect(picked(await select(db, 1, 31 * MIN, scope))).toBe(21);
    expect(waitRows(db, 20)).toEqual(['started', 'ended:unstartable']);
  });

  test('a target missing from the candidates of this call', async () => {
    const db = drained();
    seedWait(db, 20);
    const { pickSelectableCandidate } = await import('../../../auto-run-selection-pick');
    const result = await pickSelectableCandidate(db.client, 1, [other()], {
      now: () => new Date(T0 + 31 * MIN),
    });
    expect(picked(result)).toBe(21);
    expect(waitRows(db, 20)).toEqual(['started', 'ended:cannot_start_alone']);
  });

  test('an unreadable wait history leaves selection as it was', async () => {
    const db = world();
    seedWait(db, 20);
    db.prisma.workflowTransition.findMany = async () => {
      throw new Error('db down');
    };
    expect(picked(await select(db, 1, 31 * MIN))).toBe(21);
  });

  test('case 15: the rows survive a restart — a fresh client still drains', async () => {
    const before = world();
    await select(before, 1, 0);
    const after = world({ transitions: structuredClone(before.transitions) });
    expect(reasons(await select(after, 1, 30 * MIN))).toEqual(['solo_wait_drain']);
  });
});

describe('case 16: a later wait row does not move the latest-transition readers', () => {
  const addWait = (db: SoloDb, taskId: number) => {
    db.addTransition({ taskId, cause: 'solo_wait_started' });
    db.addTransition({ taskId, cause: 'solo_wait_ended' });
  };

  test('a recent verification stop stays fresh', async () => {
    current = world();
    current.addTransition({
      taskId: 20,
      cause: 'verification_stopped',
      createdAt: new Date(Date.now() - MIN),
    });
    addWait(current, 20);
    expect(await readers.hasFreshVerificationStop(20)).toBe(true);
  });

  test('a CI repair without an admission is still picked up', async () => {
    const item = {
      ...parked('recheck'),
      priority: 60,
      result: null,
      currentPhase: 'in_progress',
      orchestraSessionId: null,
      queuedAt: new Date(T0 + 1000),
    };
    const db = world({
      tasks: [anyTask({ status: 'in-progress', workflowStatus: 'in_progress' })],
      heads: {},
      items: [item],
    });
    db.addTransition({
      taskId: 20,
      cause: 'ci_repair',
      toStatus: 'in_progress',
      metadata: JSON.stringify({ attempt: 1 }),
      createdAt: new Date(T0),
    });
    addWait(db, 20);
    const pending = await readers.pendingRepairs(db.client as never, 1);
    expect(pending.map((p) => p.taskId)).toEqual([20]);
  });

  test('the recorded block cause is still completed, not duplicated', async () => {
    const db = world();
    db.addTransition({ taskId: 20, cause: 'cutoff', createdAt: new Date(T0 + MIN) });
    addWait(db, 20);
    const row = { status: 'in-progress', workflowStatus: 'in_progress', updatedAt: new Date(T0) };
    const tx = {
      task: { findUnique: async () => row, update: async () => row },
      workflowTransition: { ...db.prisma.workflowTransition, update: async () => ({}) },
    };
    const client = { $transaction: async (fn: (t: typeof tx) => unknown) => fn(tx) };
    const written = await readers.writeBlocked(client as never, {
      taskId: 20,
      reason: 'cut off',
      source: 'test',
      cause: 'cutoff',
      actor: 'system',
      alreadyRecordedCause: 'cutoff',
    });
    expect(written.transitionWritten).toBe(false);
  });

  test('the blocked reason answer still names the real cause', async () => {
    current = world({ tasks: [anyTask({ status: 'blocked' })], heads: {} });
    current.addTransition({ taskId: 20, cause: 'verify_no_changes', createdAt: new Date(T0) });
    addWait(current, 20);
    expect(await readers.respondToIntent('blocked_reason', 20)).toContain('変更が検出されません');
  });
});

test('case 17: a drain refusal is judged again every time', async () => {
  resetSelectionReuse();
  const prisma = {
    task: { findMany: async () => [] },
    workflowFile: { findMany: async () => [] },
    taskDependency: { findMany: async () => [] },
    theme: {
      findUnique: async () => ({ id: 1, workingDirectory: 'Z:/solo-drain-fake/repo' }),
      findMany: async () => [{ id: 1, workingDirectory: 'Z:/solo-drain-fake/repo' }],
    },
    userSettings: { findFirst: async () => ({ workflowDisabledGlobally: false }) },
    workflowQueueItem: { findMany: async () => [] },
  } as unknown as PrismaClient;
  let runs = 0;
  const call = () =>
    selectWithReuse(prisma, {
      input: {
        themeId: 1,
        role: 'head',
        order: 'priority',
        skipIds: [],
        globalActive: 0,
        successRate: null,
        opponents: [],
        cwd: null,
        scope: undefined,
      },
      context: noOpponentReuseContext(),
      run: async () => {
        runs++;
        return {
          found: false,
          reason: 'parallel_conflict',
          rejected: [{ taskId: 21, reason: 'solo_wait_drain', detail: 'x' }],
        };
      },
    });
  await call();
  await call();
  expect(runs).toBe(2);
});
