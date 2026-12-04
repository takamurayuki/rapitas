/**
 * auto-run-tenure-guard — a task waiting on a restart wait (task 1780)
 *
 * While a restart wait stops dispatch, a task whose next phase is `queued` and
 * has no execution row is waiting, not hung. A task with a row, a live CLI child
 * or a `running` item stays subject to the wall. The real restart-wait state is used, written
 * to a temporary data directory.
 */
import { describe, it, expect, beforeEach, afterAll } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ThemeAutoRunScheduler,
  internal,
  resetSchedulerSingleton,
  resetAllMocks,
  TEST_MAX_TASK_WALL_MS,
  mockIsAwaitingUserAnswer,
  mockHasLiveExecution,
  mockResolveLastProgressAt,
  mockNotifyHangBackstop,
  mockGetThemeActiveQueueItems,
  mockQueueItemFindMany,
  mockAgentExecutionFindMany,
  mockResumeTransition,
} from './theme-auto-run-scheduler.test-support';
import { resetRestartWaitCache } from '../../scheduling/auto-restart-merged-code/restart-wait';
import { writeRestartWaitState } from '../../scheduling/auto-restart-merged-code/restart-wait-store';
import { resetRestartWaitExemption } from './restart-wait-exemption';

const dataDir = mkdtempSync(join(tmpdir(), 'rapitas-restart-wait-'));
const previousDataDir = process.env.RAPITAS_DATA_DIR;
process.env.RAPITAS_DATA_DIR = dataDir;

let scheduler: ThemeAutoRunScheduler;
let executions: string[];
let items: string[];
let failRead: boolean;
let children: () => Array<number | null>;

/** Selected well past the 3x ceiling. */
const selectedAt = () => new Date(Date.now() - TEST_MAX_TASK_WALL_MS * 4).toISOString();
const advance = () => internal(scheduler).advanceTheme(1, 100, 'priority', 1, selectedAt());

function setRestartWait(active: boolean): void {
  writeRestartWaitState(active ? { phase: 'waiting', waitStartedAt: Date.now() - 1000 } : {});
  resetRestartWaitCache();
}

/** Rows matching `where.status.in`, as the table would return them. */
const answer = (statuses: () => string[]) =>
  (async (args: { where?: { status?: { in?: string[] } } }) => {
    if (failRead) throw new Error('db down');
    return statuses()
      .filter((status) => args.where?.status?.in?.includes(status))
      .map((status, id) => ({ id, status }));
  }) as never;

beforeEach(() => {
  resetAllMocks();
  resetSchedulerSingleton();
  children = () => [];
  resetRestartWaitExemption(() => children());
  setRestartWait(true);
  executions = [];
  items = ['queued'];
  failRead = false;
  scheduler = ThemeAutoRunScheduler.getInstance();
  mockGetThemeActiveQueueItems.mockResolvedValue([{ id: 1, taskId: 100, status: 'queued' }]);
  mockIsAwaitingUserAnswer.mockResolvedValue(false);
  mockHasLiveExecution.mockResolvedValue(false);
  mockResolveLastProgressAt.mockResolvedValue(Date.now() - TEST_MAX_TASK_WALL_MS * 4);
  mockResumeTransition.mockReset().mockResolvedValue(null);
  mockAgentExecutionFindMany.mockImplementation(answer(() => executions));
  mockQueueItemFindMany.mockImplementation(answer(() => items));
});

afterAll(() => {
  resetRestartWaitExemption();
  setRestartWait(false);
  if (previousDataDir === undefined) delete process.env.RAPITAS_DATA_DIR;
  else process.env.RAPITAS_DATA_DIR = previousDataDir;
  resetRestartWaitCache();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('hang backstop during a restart wait', () => {
  it('does not stop a task whose next phase is queued behind the wait', async () => {
    await advance();
    expect(mockNotifyHangBackstop).not.toHaveBeenCalled();
  });

  it.each([[[999]], [[null]]])('is not held back by another child (%j)', async (others) => {
    children = () => others;
    await advance();
    expect(mockNotifyHangBackstop).not.toHaveBeenCalled();
  });

  it('does not stop it right after the wait ends', async () => {
    await advance();
    setRestartWait(false);
    await advance();
    expect(mockNotifyHangBackstop).not.toHaveBeenCalled();
  });

  it.each<[string, () => void]>([
    ['no restart wait', () => setRestartWait(false)],
    ['a running execution row', () => (executions = ['running'])],
    ['a pending execution row', () => (executions = ['pending'])],
    ['a running queue item', () => (items = ['queued', 'running'])],
    ['no queued item', () => (items = [])],
    ['an unreadable queue', () => (failRead = true)],
    ['a live CLI child of the task', () => (children = () => [100])],
    [
      'unreadable CLI children',
      () =>
        (children = () => {
          throw new Error('pid down');
        }),
    ],
  ])('still stops with %s', async (_label, arrange) => {
    arrange();
    await advance();
    expect(mockNotifyHangBackstop).toHaveBeenCalled();
  });
});
