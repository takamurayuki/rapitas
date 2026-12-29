/**
 * Isolated-SQLite fixture for the late-failing-verify.md tests: the real save
 * handler runs against a throwaway database. Only the logger and the workflow
 * runner (which would start agents) are replaced.
 */
import { afterAll, mock } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '../../../../../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../../../../../src/generated/sqlite-init-sql';

// NOTE: A fixed test key keeps the save path off the OS keyring. Without it the
// resolver reaches the developer's real keychain, and on Linux keyring-guard
// refuses once a batched run holds 1024+ descriptors, failing every save (#2395).
const originalEncryptionKey = process.env.ENCRYPTION_KEY;
if (!/^[0-9a-f]{64}$/i.test(originalEncryptionKey ?? '')) {
  process.env.ENCRYPTION_KEY = 'a1'.repeat(32);
}

const dir = mkdtempSync(join(tmpdir(), 'rapitas-late-fail-'));
const dbPath = join(dir, 'test.db');
const init = new Database(dbPath);
init.exec(SQLITE_INIT_SQL);
init.close();
export const db = new PrismaClient({ datasources: { db: { url: `file:${dbPath}` } } });

const logger = { info() {}, debug() {}, warn() {}, error() {}, fatal() {} };
mock.module('../../../../../../config/database', () => ({
  prisma: db,
  ensureDatabaseConnection: async () => {},
}));
mock.module('../../../../../../config/logger', () => ({
  logger,
  createLogger: () => logger,
  getBackendLogFilePath: () => '/tmp/backend.log',
}));
const config = await import('../../../../../../config');
mock.module('../../../../../../config', () => ({
  ...config,
  prisma: db,
  createLogger: () => logger,
}));
export const startProcessing = mock(() => {});
mock.module('../../../../../../services/workflow/workflow-runner', () => ({
  WorkflowRunner: { getInstance: () => ({ startProcessing }) },
}));

afterAll(async () => {
  await db.$disconnect();
  rmSync(dir, { recursive: true, force: true });
  if (originalEncryptionKey === undefined) delete process.env.ENCRYPTION_KEY;
  else process.env.ENCRYPTION_KEY = originalEncryptionKey;
});

export const LATE_FAIL = 'late_fail_verify_admitted';

export const PASS_REPORT = `# 検証レポート

## 検証結果サマリ
全体判定: ✅ 検証成功
`;

export const FAIL_REPORT = `# 検証レポート

## 検証結果サマリ
全体判定: ❌ 検証失敗

F1: 保護パスの判定が本文のスキーマ変更を見落とす。
`;

// NOTE: Ids far above any real task: reading a missing workflow file falls back
// to the legacy on-disk directory of that task id.
let nextTaskId = 987_000_000;

/** A task parked at verify_done with a saved passing verify.md (and plan.md by default). */
export async function createVerifiedTask(
  over: Record<string, unknown> = {},
  opts: { plan?: boolean } = {},
) {
  const task = await db.task.create({
    data: {
      id: ++nextTaskId,
      title: '遅れて届く不合格',
      status: 'in-progress',
      workflowStatus: 'verify_done',
      ...over,
    },
  });
  const file = (fileType: string, content: string) =>
    db.workflowFile.create({
      data: { taskId: task.id, fileType, content, sha256: 'x', sizeBytes: content.length },
    });
  await file('verify', PASS_REPORT);
  if (opts.plan !== false) await file('plan', '# 実装計画\n');
  return task;
}

/** An agent run of the task, in the given session mode and status. */
export async function addRun(taskId: number, mode: string | null, status = 'running') {
  const config =
    (await db.developerModeConfig.findFirst({ where: { taskId } })) ??
    (await db.developerModeConfig.create({ data: { taskId } }));
  const session = await db.agentSession.create({ data: { configId: config.id, mode } });
  return db.agentExecution.create({
    data: { sessionId: session.id, command: 'run', status, startedAt: new Date() },
  });
}

export const countCause = (taskId: number, cause: string) =>
  db.workflowTransition.count({ where: { taskId, cause } });

export const readTask = (taskId: number) => db.task.findUniqueOrThrow({ where: { id: taskId } });

export const readVerify = async (taskId: number) =>
  (
    await db.workflowFile.findUniqueOrThrow({
      where: { taskId_fileType: { taskId, fileType: 'verify' } },
    })
  ).content;

/** PUT /workflow/tasks/:id/files/verify through the real handler. */
export async function saveVerify(
  taskId: number,
  content: string | { content: string },
  source?: string,
) {
  const { handleSaveFile } = await import('../../../workflow-handlers-files');
  const set = { status: 200 };
  const body = (await handleSaveFile({
    params: { taskId: String(taskId), fileType: 'verify' },
    body: content,
    set,
    ...(source ? { headers: { 'x-rapitas-source': source } } : {}),
  } as Parameters<typeof handleSaveFile>[0])) as Record<string, unknown>;
  return { status: set.status, body };
}
