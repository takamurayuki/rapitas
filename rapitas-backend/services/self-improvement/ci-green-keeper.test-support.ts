/**
 * ci-green-keeper.test-support
 *
 * Drives the CI watch from the production scheduler tick with only the gh process
 * faked, so the whole wiring (ci_watch row → runCiWatch → runCiWatchWith) runs.
 * Import before anything that loads ci-green-keeper: it replaces child_process.
 */
import { mock, spyOn } from 'bun:test';
import * as childProcess from 'node:child_process';
import * as watchdog from '../system/event-loop-lag-watchdog';
import { promisify } from 'node:util';
import type { PrismaClient } from '../../generated/prisma-sqlite';
import type { BacklogJobKind } from '../scheduling/backlog-schedule-service';

const realChildProcess = { ...childProcess };
const realWatchdog = { ...watchdog };

/** gh commands the watch ran, in order. */
const commands: string[] = [];
let jobFinished: (kind: string) => void = () => {};

/** One red run of a workflow without advisory jobs. */
function ghOutput(command: string): string {
  if (command.includes(' run list ')) {
    return JSON.stringify([
      {
        databaseId: 5,
        workflowName: 'Build Tauri App',
        status: 'completed',
        conclusion: 'failure',
        createdAt: '2026-12-27T00:00:00Z',
      },
    ]);
  }
  return JSON.stringify({ jobs: [{ name: 'Build', conclusion: 'failure' }] });
}

const fakeExec = Object.assign(() => {}, {
  [promisify.custom]: async (command: string) => {
    commands.push(command);
    return { stdout: ghOutput(command), stderr: '' };
  },
});

mock.module('node:child_process', () => ({ ...realChildProcess, exec: fakeExec }));
mock.module('../system/event-loop-lag-watchdog', () => ({
  ...realWatchdog,
  markEventLoopSection: (name: string) => () => jobFinished(name),
}));
mock.module('../workflow/guard-incident-filer', () => ({
  startGuardIncidentFiler: () => {},
  stopGuardIncidentFiler: () => {},
}));

/**
 * Run one poll of the backlog scheduler with only ci_watch due, and wait for the
 * job it starts.
 *
 * @param db - Test database / テスト用DB
 * @param lastRunAt - Previous ci_watch start; omitted means never run / 前回の開始時刻
 * @returns gh commands the watch ran / 実行されたghコマンド
 * @throws When no ci_watch job finishes / ジョブが終わらない場合
 */
export async function fireScheduledCiWatch(db: PrismaClient, lastRunAt?: Date): Promise<string[]> {
  const { startBacklogScheduler, stopBacklogScheduler } =
    await import('../scheduling/backlog-scheduler');
  const { BACKLOG_JOB_KINDS } = await import('../scheduling/backlog-schedule-service');
  await db.backlogSchedule.deleteMany({});
  await db.backlogSchedule.createMany({
    data: BACKLOG_JOB_KINDS.map((kind: BacklogJobKind) => ({
      kind,
      enabled: kind === 'ci_watch',
      frequency: 'daily',
      hour: 0,
      weekday: 1,
      lastRunAt: kind === 'ci_watch' ? lastRunAt : null,
    })),
  });
  commands.length = 0;
  const finished = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('ci_watch did not run')), 3000);
    jobFinished = (name) => {
      if (name !== 'backlog-job:ci_watch') return;
      clearTimeout(timer);
      resolve();
    };
  });

  let tick: () => void = () => {};
  const interval = spyOn(globalThis, 'setInterval').mockImplementation(((handler: () => void) => {
    tick = handler;
    return 0;
  }) as never);
  try {
    startBacklogScheduler();
  } finally {
    interval.mockRestore();
  }
  try {
    tick();
    await finished;
  } finally {
    stopBacklogScheduler();
  }
  return [...commands];
}
