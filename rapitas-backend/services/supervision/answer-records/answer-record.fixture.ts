/**
 * answer-record.fixture
 *
 * A throwaway SQLite database built from the production init SQL, and the row
 * builders the answer-record tests share. Imports nothing from config, so a
 * test can mock config/database with this client before loading the code.
 */
import { setDefaultTimeout } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '../../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../../src/generated/sqlite-init-sql';

// Real SQLite writes on a loaded Windows host exceed bun's 5s default.
setDefaultTimeout(30_000);
const dir = mkdtempSync(join(tmpdir(), 'rapitas-answer-records-'));
const dbPath = join(dir, 'test.db');
const init = new Database(dbPath);
init.exec(SQLITE_INIT_SQL);
init.close();
/** The test database client. */
export const db = new PrismaClient({ datasources: { db: { url: `file:${dbPath}` } } });

/** Remove every task (cascading its rows) and every assistant action. */
export async function resetDb(): Promise<void> {
  await db.assistantAction.deleteMany();
  // eslint-disable-next-line local/no-unguarded-task-delete -- throwaway database in a temp dir
  await db.task.deleteMany();
}

/** Disconnect and delete the database file. */
export async function closeDb(): Promise<void> {
  await db.$disconnect();
  rmSync(dir, { recursive: true, force: true });
}

/** Count of stored answer records. */
export const rowCount = () =>
  db.assistantAction.count({ where: { capabilityId: 'supervision.answer-record' } });

const T0 = Date.parse('2026-11-01T00:00:00Z');
export const at = (s: number) => new Date(T0 + s * 1000);
export const NOW = at(10_000);
export const PROXY = 'オペレーター代理回答';
const FENCE = '```';
type Opt = { key: string; label: string; planRevision?: boolean; mutatesGate?: boolean };
export const qmd = (qs: { id: string; summary?: string; options: Opt[]; recommended?: string }[]) =>
  `# 質問\n\n${FENCE}json:options\n${JSON.stringify({
    questions: qs.map((q) => ({ summary: 's', recommended: '', ...q })),
  })}\n${FENCE}`;
export const AB = qmd([
  {
    id: 'Q1',
    options: [
      { key: 'A', label: '続ける' },
      { key: 'B', label: '止める', mutatesGate: true },
    ],
    recommended: 'A',
  },
]);
export const answered = (pre: string, body: string) => `${pre}\n\n## 回答\n${body}`;

export async function task(workflowStatus = 'in_progress') {
  return (await db.task.create({ data: { title: 't', workflowStatus } })).id;
}
export async function tr(
  taskId: number,
  s: number,
  cause: string,
  o: { to?: string; actor?: string; meta?: Record<string, unknown> } = {},
) {
  const row = await db.workflowTransition.create({
    data: {
      taskId,
      fromStatus: 'in_progress',
      toStatus: o.to ?? 'in_progress',
      actor: o.actor ?? 'user',
      cause,
      createdAt: at(s),
      metadata: JSON.stringify(o.meta ?? {}),
    },
  });
  return row.id;
}
export const pause = (taskId: number, s: number, cause = 'file_saved:question', meta = {}) =>
  tr(taskId, s, cause, { to: 'awaiting_question', actor: 'implementer', meta });
export async function version(taskId: number, s: number, content: string) {
  await db.workflowFileVersion.create({
    data: { taskId, fileType: 'question', content, sha256: 'x', sizeBytes: 1, archivedAt: at(s) },
  });
}
export async function current(taskId: number, content: string) {
  await db.workflowFile.create({
    data: { taskId, fileType: 'question', content, sha256: 'x', sizeBytes: 1 },
  });
}
