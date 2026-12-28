/**
 * screen-mock-recovery.sqlite.test
 *
 * Against real SQLite: a mock round left at "generating" by a backend restart (2323, 2325
 * and 2332 on 12-26 showed only 作り直す for a day and a half) is drawn again by the
 * reconciler pass, while a round this process is still drawing, a fresh one and a ready
 * one are left alone. Only the model call is replaced.
 */
import { afterAll, beforeEach, describe, expect, it, mock } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '../../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../../src/generated/sqlite-init-sql';

const dir = mkdtempSync(join(tmpdir(), 'rapitas-mock-recovery-'));
const dbPath = join(dir, 'test.db');
const init = new Database(dbPath);
init.exec(SQLITE_INIT_SQL);
init.close();
const db = new PrismaClient({ datasources: { db: { url: `file:${dbPath}` } } });

const noop = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../../config/logger', () => ({ createLogger: () => noop, logger: noop }));
mock.module('../../../config/database', () => ({
  prisma: db,
  ensureDatabaseConnection: () => Promise.resolve(),
}));
mock.module('../../../config', () => ({ prisma: db, createLogger: () => noop }));

let draws = 0;
const html = (n: number) => `<!DOCTYPE html><html><body><p>案${n}</p></body></html>`;
mock.module('./screen-mock-generate', () => ({
  RESEARCH_CHARS: 6_000,
  MockTimeoutError: class MockTimeoutError extends Error {},
  generateOne: async () => {
    draws++;
    return html(9);
  },
  generate: async () => {
    draws++;
    return {
      mocks: [1, 2, 3].map((n) => ({ id: `mock-${n}`, summary: `案${n}`, html: html(n) })),
      usageContext: null,
    };
  },
}));

const { recoverStrandedMockRounds, markMockGenerating, clearMockGenerating, STRANDED_AFTER_MS } =
  await import('./screen-mock-recovery');

afterAll(async () => {
  await db.$disconnect();
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(async () => {
  draws = 0;
  await db.workflowTransition.deleteMany({});
  await db.workflowFile.deleteMany({});
  await db.task.deleteMany({});
});

async function seedRound(state: 'generating' | 'ready', ageMs: number, extra = {}) {
  const task = await db.task.create({
    data: { title: `画面のタスク ${Math.random()}`, workflowStatus: 'awaiting_question' },
  });
  await db.workflowTransition.create({
    data: {
      taskId: task.id,
      fromStatus: 'research_done',
      toStatus: 'awaiting_question',
      actor: 'system',
      cause: 'screen_mock_question',
      createdAt: new Date(Date.now() - ageMs),
      metadata: JSON.stringify({
        previousStatus: 'research_done',
        kind: 'execution_continuation',
        round: 1,
        questionId: 'screen-mock-r1',
        state,
        mocks: [],
        rejections: [],
        ...extra,
      }),
    },
  });
  return task.id;
}

async function latestRound(taskId: number) {
  const row = await db.workflowTransition.findFirst({
    where: { taskId, cause: 'screen_mock_question' },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
  });
  return JSON.parse(String(row?.metadata)) as { round: number; state: string; mocks: unknown[] };
}

describe('recoverStrandedMockRounds', () => {
  it('draws again a round left generating by a restart, and the mocks can be chosen', async () => {
    const id = await seedRound('generating', STRANDED_AFTER_MS + 60_000);
    expect(await recoverStrandedMockRounds()).toBe(1);
    const round = await latestRound(id);
    expect(round).toMatchObject({ round: 2, state: 'ready' });
    expect(round.mocks).toHaveLength(3);
    const file = await db.workflowFile.findFirst({ where: { taskId: id, fileType: 'question' } });
    expect(String(file?.content)).toContain('"mock-1"');
    expect(draws).toBe(1);
  });

  it('leaves a round this process is still drawing', async () => {
    const id = await seedRound('generating', STRANDED_AFTER_MS + 60_000);
    markMockGenerating(id);
    try {
      expect(await recoverStrandedMockRounds()).toBe(0);
    } finally {
      clearMockGenerating(id);
    }
    expect((await latestRound(id)).round).toBe(1);
    expect(draws).toBe(0);
  });

  it('leaves a fresh generating round and a ready one', async () => {
    const fresh = await seedRound('generating', 1_000);
    const ready = await seedRound('ready', STRANDED_AFTER_MS + 60_000);
    expect(await recoverStrandedMockRounds()).toBe(0);
    expect((await latestRound(fresh)).round).toBe(1);
    expect((await latestRound(ready)).round).toBe(1);
  });

  it('draws again a stranded single-mock round from its retry input', async () => {
    const id = await seedRound('generating', STRANDED_AFTER_MS + 60_000, {
      variant: 'single',
      baseRound: 1,
      sourceKey: 'mock-1',
      comments: [],
      retry: { baseHtml: html(1), comments: [{ target: null, text: '見出しを大きく' }] },
    });
    expect(await recoverStrandedMockRounds()).toBe(1);
    const round = await latestRound(id);
    expect(round.round).toBe(2);
    expect(round.state).not.toBe('generating');
    expect(draws).toBeGreaterThan(0);
  });
});
