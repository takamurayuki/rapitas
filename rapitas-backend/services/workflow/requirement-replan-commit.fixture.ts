/**
 * requirement-replan-commit.fixture
 *
 * Isolated SQLite database and review data for the requirement-replan-commit suites.
 * Split from the test file for the file-size limit (task 1669).
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { PrismaClient } from '../../generated/prisma-sqlite';
import type { PrismaClient as PostgresClient } from '../../generated/prisma-postgres';
import { commitRequirementReplan, completeReviewedTask } from './requirement-replan-commit';
import { replanSnapshotDigest } from './requirement-replan-evidence';
import type { ReplanReviewResult } from './requirement-replan-review';
export let dir: string;
export let db: PrismaClient;
export const now = new Date('2026-09-08T00:00:00Z');
export const snapshot = {
  title: 'test',
  description: '',
  goals: [],
  constraints: [],
  acceptanceCriteria: ['完了状態を維持'],
  plan: '状態処理は非対象',
  verify: '完了状態を上書きした',
};
export const digest = replanSnapshotDigest(snapshot);
export const review: ReplanReviewResult = {
  snapshotDigest: digest,
  durationMs: 10,
  tokensUsed: 20,
  modelName: null,
  verdict: {
    kind: 'mismatch',
    reason: '条件と非対象指定の矛盾',
    evidence: {
      snapshotDigest: digest,
      criterionIndex: 0,
      criterion: snapshot.acceptanceCriteria[0],
      planQuote: snapshot.plan,
      failureQuote: snapshot.verify,
    },
  },
};
export const commit = () =>
  commitRequirementReplan(db as unknown as PostgresClient, 1, now, review);

export async function setupReplanDb() {
  dir = await mkdtemp(join(tmpdir(), 'rapitas-replan-test-'));
  db = new PrismaClient({
    datasources: { db: { url: `file:${join(dir, 'test.db').replace(/\\/g, '/')}` } },
  });
  // Minimal isolated schema for the real Prisma queries; never reads the operational database.
  for (const sql of [
    'CREATE TABLE Task (workspaceId INTEGER, id INTEGER PRIMARY KEY, title TEXT, description TEXT, goals TEXT, constraints TEXT, acceptanceCriteria TEXT, status TEXT, workflowStatus TEXT, updatedAt DATETIME, themeId INTEGER)',
    'CREATE TABLE WorkflowFile (workspaceId INTEGER, id INTEGER PRIMARY KEY, taskId INTEGER, fileType TEXT, content TEXT, UNIQUE(taskId,fileType))',
    'CREATE TABLE DeveloperModeConfig (workspaceId INTEGER, id INTEGER PRIMARY KEY, taskId INTEGER)',
    'CREATE TABLE AgentSession (workspaceId INTEGER, id INTEGER PRIMARY KEY, configId INTEGER)',
    "CREATE TABLE AgentExecution (workspaceId INTEGER, id INTEGER PRIMARY KEY, command TEXT NOT NULL DEFAULT 'execute', sessionId INTEGER, status TEXT, startedAt DATETIME)",
    'CREATE TABLE ThemeAutoRun (workspaceId INTEGER, id INTEGER PRIMARY KEY, themeId INTEGER UNIQUE, status TEXT)',
    'CREATE TABLE WorkflowTransition (workspaceId INTEGER, id INTEGER PRIMARY KEY AUTOINCREMENT, taskId INTEGER, fromStatus TEXT, toStatus TEXT, actor TEXT, cause TEXT, phase TEXT, executionId INTEGER, sessionId INTEGER, metadata TEXT DEFAULT "{}", invariantViolation BOOLEAN DEFAULT 0, invariantMessage TEXT, createdAt DATETIME DEFAULT CURRENT_TIMESTAMP)',
    'CREATE TABLE RequirementReviewClaim (id INTEGER PRIMARY KEY AUTOINCREMENT, taskId INTEGER, snapshotDigest TEXT, requestKey TEXT, status TEXT, claimToken TEXT, ownerInstanceId TEXT, heartbeatAt DATETIME, resultJson TEXT, reason TEXT, createdAt DATETIME DEFAULT CURRENT_TIMESTAMP, updatedAt DATETIME, UNIQUE(taskId,snapshotDigest))',
    'CREATE TABLE RequirementReviewRetryRequest (workspaceId INTEGER, id INTEGER PRIMARY KEY AUTOINCREMENT, requestId TEXT UNIQUE, taskId INTEGER, consumedAt DATETIME, createdAt DATETIME DEFAULT CURRENT_TIMESTAMP)',
    // Notes stage 1: a verify completion writes its deliverable record in the
    // same transaction (recordTaskCompletionTx), so the commit needs the table.
    'CREATE TABLE TaskDeliverableCompletion (taskId INTEGER PRIMARY KEY, workspaceId INTEGER, mode TEXT NOT NULL, completedAt DATETIME NOT NULL, state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, lastAttemptAt DATETIME)',
  ])
    await db.$executeRawUnsafe(sql);
  await db.$executeRawUnsafe(
    'INSERT INTO Task (id, title, description, goals, constraints, acceptanceCriteria, status, workflowStatus, updatedAt, themeId) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, NULL)',
    snapshot.title,
    snapshot.description,
    '[]',
    '[]',
    JSON.stringify(snapshot.acceptanceCriteria),
    'in-progress',
    'plan_approved',
    now,
  );
  await db.$executeRawUnsafe(
    'INSERT INTO WorkflowFile (id, taskId, fileType, content) VALUES (1,1,?,?), (2,1,?,?)',
    'plan',
    snapshot.plan,
    'verify',
    snapshot.verify,
  );
  await db.$executeRawUnsafe('ALTER TABLE Task ADD COLUMN workflowMode TEXT');
  await db.$executeRawUnsafe(
    'CREATE TABLE WorkflowModeConfig (workspaceId INTEGER, id INTEGER PRIMARY KEY, mode TEXT UNIQUE, stepDefinitions TEXT)',
  );
}

export async function teardownReplanDb() {
  await db?.$disconnect();
  // Only the unique directory returned by mkdtemp is removed.
  if (dir) {
    const target = resolve(dir);
    if (
      dirname(target) !== resolve(tmpdir()) ||
      !basename(target).startsWith('rapitas-replan-test-')
    ) {
      throw new Error('Refusing cleanup outside the isolated test directory');
    }
    await rm(target, { recursive: true, force: true });
  }
}

export async function prepareCompletion() {
  await db.$executeRawUnsafe('ALTER TABLE Task ADD COLUMN parentId INTEGER');
  await db.$executeRawUnsafe('ALTER TABLE Task ADD COLUMN completedAt DATETIME');
  return () =>
    completeReviewedTask(
      db as unknown as PostgresClient,
      {
        taskId: 1,
        executionId: null,
        evaluatedUpdatedAt: now,
        review: { ...review, verdict: { kind: 'no_mismatch', reason: 'matching requirements' } },
      },
      { cause: 'verify_passed' },
    );
}
