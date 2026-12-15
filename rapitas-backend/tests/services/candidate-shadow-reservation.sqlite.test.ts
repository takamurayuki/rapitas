/**
 * candidate-shadow-reservation.sqlite.test
 *
 * The candidate shadow's daily cap against a real SQLite database (production
 * init SQL): the last slot under concurrency, reservations that survive a
 * reconnect, and the local-day window. Kept outside the CI gate suite because
 * it loads the generated SQLite client.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../src/generated/sqlite-init-sql';

const dir = mkdtempSync(join(tmpdir(), 'rapitas-candidate-shadow-'));
const dbPath = join(dir, 'test.db');
const init = new Database(dbPath);
init.exec(SQLITE_INIT_SQL);
init.close();
const open = () => new PrismaClient({ datasources: { db: { url: `file:${dbPath}` } } });
let db = open();
const createLogger = () => ({ info() {}, warn() {}, error() {}, debug() {} });
mock.module('../../config/database', () => ({
  get prisma() {
    return db;
  },
}));
mock.module('../../config/logger', () => ({ createLogger }));
mock.module('../../services/memory/timeline', () => ({
  appendEvent: async (e: { eventType: string; payload: unknown }) =>
    db.timelineEvent.create({
      data: { eventType: e.eventType, payload: JSON.stringify(e.payload) },
    }),
}));

const { reserveShadowRun, recordCandidateRow, loadCandidateSummaries } =
  await import('../../services/agents/verification/candidate-shadow/candidate-shadow-ledger');

const noon = new Date(2026, 11, 7, 12);
const reserve = (cap: number, now: Date = noon) =>
  reserveShadowRun({
    cap,
    taskId: 1,
    candidateKey: 'codex:gpt-a',
    diffFingerprint: 'fp',
    clock: () => now,
  });

beforeEach(async () => {
  await db.timelineEvent.deleteMany();
});
afterAll(async () => {
  await db.$disconnect();
  // Windows can hold the file for a moment after disconnect; a leftover temp
  // directory is not a test failure.
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {}
});

describe('candidate shadow daily cap (SQLite)', () => {
  test('最後の1枠を二重に予約しない', async () => {
    const results = await Promise.allSettled([reserve(2), reserve(2), reserve(2), reserve(2)]);
    const granted = results.filter((r) => r.status === 'fulfilled' && r.value !== null);
    expect(granted).toHaveLength(2);
    expect(await db.timelineEvent.count()).toBe(2);
  });

  test('失敗と再接続の後も当日の予約を数える', async () => {
    // Reserved, then the call failed: no comparison row is ever written.
    expect(typeof (await reserve(1))).toBe('string');
    await db.$disconnect();
    db = open();
    expect(await reserve(1)).toBeNull();
    // The next local day starts empty; the last second of this one does not.
    expect(await reserve(1, new Date(2026, 11, 7, 23, 59, 59))).toBeNull();
    expect(typeof (await reserve(1, new Date(2026, 11, 8, 0, 0, 0)))).toBe('string');
  });

  test('比較の行は予約と二重に数えず、予約の行は集計に入らない', async () => {
    const reservationId = (await reserve(2, new Date()))!;
    await recordCandidateRow({
      taskId: 1,
      role: 'reviewer-1',
      candidateKey: 'codex:gpt-a',
      currentVerdict: 'pass',
      candidateVerdict: 'pass',
      match: true,
      candidateOnlyHashes: [],
      currentOnlyHashes: [],
      uncriteriaCount: { candidate: 0, current: 0 },
      currentDurationMs: 1,
      candidateDurationMs: 1,
      currentTokens: null,
      candidateTokens: null,
      diffFingerprint: 'fp',
      reviewedAt: new Date().toISOString(),
      reservationId,
    });
    expect(typeof (await reserve(2, new Date()))).toBe('string');
    const [summary] = await loadCandidateSummaries({ loadProblems: async () => [] });
    expect(summary).toMatchObject({ count: 1, unknown: 0 });
  });
});
