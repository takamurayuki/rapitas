/**
 * interrupted-publication.test
 *
 * A refused save leaves a `transition_rejected` row and changes nothing else.
 * It must not hide the screen-result confirmation that says the PR pipeline
 * never ended: on 2026-12-26 one refused verify.md save on task 2316 became
 * the newest row, the PR-only retry was skipped, and the task was requeued as
 * an orphan — headed for a full redo instead of just opening its PR. Real SQLite.
 */
import { afterAll, describe, expect, it, mock } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { Database } from 'bun:sqlite';
import { SQLITE_INIT_SQL } from '../../../src/generated/sqlite-init-sql';

const logger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  trace: () => {},
  child: () => logger,
};
mock.module('../../../config/logger', () => ({
  createLogger: () => logger,
  logger,
  getBackendLogFilePath: () => '',
}));

const workDir = mkdtempSync(join(tmpdir(), 'interrupted-publication-'));
const dbPath = join(workDir, 'test.db');
const schema = new Database(dbPath);
// The init SQL references tables before creating them.
schema.exec('PRAGMA foreign_keys = OFF;');
schema.exec('PRAGMA journal_mode = WAL;');
schema.exec(SQLITE_INIT_SQL);
schema.close();

const previousUrl = process.env.DATABASE_URL;
process.env.DATABASE_URL = `file:${dbPath.split(sep).join('/')}`;

const { prisma } = await import('../../../config/database');
const { holdInterruptedPublication } = await import('./interrupted-publication');

afterAll(async () => {
  await prisma.$disconnect();
  if (previousUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousUrl;
  try {
    rmSync(workDir, { recursive: true, force: true });
  } catch {
    // Windows can keep the engine's file handle a moment longer; the OS temp dir is disposable.
  }
});

/** A verify_done task whose transitions are `causes`, oldest first. */
async function seed(causes: string[]): Promise<number> {
  const task = await prisma.task.create({
    data: { title: 't', status: 'in-progress', workflowStatus: 'verify_done' },
  });
  for (const cause of causes) {
    await prisma.workflowTransition.create({
      data: {
        taskId: task.id,
        fromStatus: 'verify_done',
        toStatus: 'verify_done',
        actor: 'system',
        cause,
      },
    });
  }
  return task.id;
}

async function hold(taskId: number): Promise<{ held: boolean; status: string | undefined }> {
  const held = await holdInterruptedPublication({ id: taskId, workflowStatus: 'verify_done' });
  const row = await prisma.task.findUnique({ where: { id: taskId }, select: { status: true } });
  return { held, status: row?.status };
}

describe('holdInterruptedPublication', () => {
  it('holds a task whose newest row is the confirmation', async () => {
    expect(await hold(await seed(['screen_result_confirmed']))).toEqual({
      held: true,
      status: 'blocked',
    });
  });

  it('a refused save after the confirmation does not hide it', async () => {
    const taskId = await seed(['screen_result_confirmed', 'transition_rejected']);
    expect(await hold(taskId)).toEqual({ held: true, status: 'blocked' });
  });

  it('a real step after the confirmation means the pipeline ended', async () => {
    const taskId = await seed(['screen_result_confirmed', 'verify_pr_created']);
    expect(await hold(taskId)).toEqual({ held: false, status: 'in-progress' });
  });
});
