/**
 * review-hold.verifier-override テスト
 *
 * Task 1845 on a real SQLite database: the one write point of an
 * ineligible-verifier hold refuses it when a resolution record newer than the
 * one the inquiry started from exists (compared by id, inside the same UPDATE),
 * while an override publication has not judged the verifier, or once a person's
 * override is newer than the deferral. A value that cannot be read writes
 * nothing. Nothing here replaces holdForHumanReview.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '../../generated/prisma-sqlite';

const noop = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../config/logger', () => ({ createLogger: () => noop, logger: noop }));

type Args = { where?: { cause?: unknown }; select?: Record<string, unknown> };
let dir: string;
let db: PrismaClient;
let queries: string[] = [];
/** Runs once, right before the hold write opens. */
let beforeWrite: (() => Promise<unknown>) | null = null;
/** Cause whose newest-record read fails. */
let unreadableCause: string | null = null;
/** Fails every read of Task.updatedAt. */
let updatedAtDown = false;
/** Runs once, right after the completion check read its newest verify record. */
let afterVerifyRecordRead: (() => Promise<unknown>) | null = null;
/** Returns resolution records without their id. */
let idLost = false;

const runInterrupt = async () => {
  const interrupt = beforeWrite;
  beforeWrite = null;
  await interrupt?.();
};

const prisma = new Proxy({} as PrismaClient, {
  get: (_t, key) => {
    if (key === '$transaction') {
      return async (...args: unknown[]) => {
        await runInterrupt();
        return Reflect.apply(db.$transaction, db, args);
      };
    }
    if (key === 'workflowTransition') {
      const findFirst = async (a: Args) => {
        if (a.where?.cause === unreadableCause) throw new Error('db down');
        const row = await db.workflowTransition.findFirst(a as never);
        if (typeof a.where?.cause === 'object') {
          const interrupt = afterVerifyRecordRead;
          afterVerifyRecordRead = null;
          await interrupt?.();
        }
        return idLost && row ? { ...row, id: undefined } : row;
      };
      return new Proxy(db.workflowTransition, {
        get: (target, k) => (k === 'findFirst' ? findFirst : Reflect.get(target, k)),
      });
    }
    if (key === 'task') {
      return {
        findUnique: async (a: Args) => {
          if (updatedAtDown && a.select?.updatedAt) throw new Error('db down');
          return db.task.findUnique(a as never);
        },
        updateMany: async (a: never) => {
          await runInterrupt();
          return db.task.updateMany(a);
        },
      };
    }
    return Reflect.get(db, key);
  },
});
mock.module('../../config/database', () => ({ prisma }));
mock.module('../memory/timeline', () => ({ appendEvent: async () => ({ id: 1 }) }));

/** Holds the verifier-run read open so a resolution can land mid-inquiry. */
let answerRun: Promise<void> | null = null;
mock.module('./verifier-latest-run', () => ({
  readLatestReviewRun: async () => {
    await answerRun;
    return { modelName: null, status: 'running', session: { mode: 'workflow-verifier' } };
  },
}));

const claims = await import('./publish/override/override-publish-claim');
const { holdForHumanReview, clearReviewHold, readReviewHold } = await import('./review-hold');
const { holdIfVerifierIneligible } = await import('./verifier-eligibility');
const { verifierConfirmedForCompletion } = await import('./verifier-completion-check');

const TASK = 5;
const RESOLVED = 'adversarial_review_hold_resolved';
const DEFERRED = 'verifier_eligibility_deferred';
const REFUSED = 'verifier_eligibility_hold_refused';
const HELD = 'adversarial_review_awaiting_human';
const SAME_MS = new Date('2026-12-08T00:00:00.000Z');

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'rapitas-verifier-override-'));
  const client = new PrismaClient({
    datasources: { db: { url: `file:${join(dir, 'test.db').replaceAll('\\', '/')}` } },
    log: [{ emit: 'event', level: 'query' }],
  });
  client.$on('query' as never, ((e: { query: string }) => queries.push(e.query)) as never);
  db = client as unknown as PrismaClient;
  for (const sql of [
    'CREATE TABLE Task (workspaceId INTEGER, id INTEGER PRIMARY KEY, goals TEXT, constraints TEXT, acceptanceCriteria TEXT, status TEXT, workflowStatus TEXT, haltReason TEXT, haltedAt DATETIME, resumeCondition TEXT, updatedAt DATETIME)',
    'CREATE TABLE WorkflowTransition (workspaceId INTEGER, id INTEGER PRIMARY KEY AUTOINCREMENT, taskId INTEGER, fromStatus TEXT, toStatus TEXT, actor TEXT, cause TEXT, phase TEXT, executionId INTEGER, sessionId INTEGER, metadata TEXT DEFAULT "{}", invariantViolation BOOLEAN DEFAULT 0, invariantMessage TEXT, createdAt DATETIME DEFAULT CURRENT_TIMESTAMP)',
  ])
    await db.$executeRawUnsafe(sql);
  await db.$executeRawUnsafe(
    "INSERT INTO Task (id, goals, constraints, acceptanceCriteria, status, workflowStatus, updatedAt) VALUES (?, '[]', '[]', '[\"a\"]', 'in-progress', 'verify_done', ?)",
    TASK,
    SAME_MS,
  );
  queries = [];
  beforeWrite = null;
  unreadableCause = null;
  updatedAtDown = false;
  idLost = false;
  afterVerifyRecordRead = null;
  answerRun = null;
  claims.resetOverridePublishClaims();
});
afterEach(async () => {
  await db.$disconnect();
  await rm(dir, { recursive: true, force: true });
});

const record = (cause: string, metadata: object = {}) =>
  db.workflowTransition.create({
    data: {
      taskId: TASK,
      toStatus: 'verify_done',
      actor: 'system',
      cause,
      metadata: JSON.stringify(metadata),
      createdAt: SAME_MS,
    },
  });
const resolveHold = (action: 'override' | 'accept') => record(RESOLVED, { action });
const defer = () => record(DEFERRED);
const hold = (source: string, reason = 'ineligible_verifier') =>
  holdForHumanReview({
    taskId: TASK,
    reason: reason as 'ineligible_verifier',
    detail: 'd',
    findings: [],
    source,
  });
const written = async () =>
  (await db.task.findUnique({ where: { id: TASK }, select: { haltReason: true } }))?.haltReason ===
  'awaiting_review_decision';
const records = (cause: string) =>
  db.workflowTransition.findMany({ where: { taskId: TASK, cause } });

/** Start an inquiry, run `interrupt` while the verifier-run read is open, then let it answer. */
const inquireThen = async (interrupt: () => Promise<unknown>) => {
  let answer: () => void = () => {};
  answerRun = new Promise<void>((r) => (answer = r));
  const inquiry = holdIfVerifierIneligible({ taskId: TASK, source: 'merge_watcher' });
  await new Promise((r) => setTimeout(r, 100));
  await interrupt();
  answer();
  return inquiry;
};

const OTHER_SOURCES = [
  'http_save',
  'cli_epilogue',
  'manual_settle',
  'runner_recovery',
  'merge_watcher',
  'merge_recovery',
  'blocked_pr_retry',
  'blocked_evidence',
  'subtask_parent',
  'status_sync',
  'post_execution_review',
] as const;

describe('override の公開が検証役を判定する前', () => {
  test.each(OTHER_SOURCES)('%s は保留を書かない', async (source) => {
    claims.claimOverridePublish(TASK);
    expect(await hold(source)).toBe('cas_lost');
    expect(await written()).toBe(false);
    expect(await records(HELD)).toHaveLength(0);
    expect(await records(REFUSED)).toHaveLength(1);
  });

  test('判定が済めば、印だけでは止めない', async () => {
    claims.claimOverridePublish(TASK).setAwaitingVerifierRun(false);
    expect(await hold('merge_watcher')).toBe('held');
    expect(await records(HELD)).toHaveLength(1);
  });
});

describe('override の解消記録が後回しより新しい', () => {
  test.each(OTHER_SOURCES)('%s は保留を書かない', async (source) => {
    await defer();
    await resolveHold('override');
    expect(await hold(source)).toBe('cas_lost');
    expect(await written()).toBe(false);
  });

  test('解消の後に始めた照会は、繰り返しても拒否の記録を増やさない', async () => {
    await defer();
    await resolveHold('override');
    await hold('merge_watcher');
    await hold('merge_watcher');
    expect(await records(REFUSED)).toHaveLength(0);
  });
});

describe('解消の後に始めた照会はこれまでどおり書く', () => {
  test('解消の記録が無ければ書く', async () => {
    await defer();
    expect(await hold('merge_watcher')).toBe('held');
    expect(await written()).toBe(true);
  });

  test('後回しが無ければ従来どおり書く', async () => {
    await resolveHold('override');
    expect(await hold('merge_watcher')).toBe('held');
  });

  test('解消の記録が後回しより古ければ書く', async () => {
    await resolveHold('override');
    await defer();
    expect(await hold('merge_watcher')).toBe('held');
  });

  test('解消が accept', async () => {
    await defer();
    await resolveHold('accept');
    expect(await hold('merge_watcher')).toBe('held');
  });

  test.each(['override_publish', 'review_override_binding'])(
    'override 自身の書き込み（%s）',
    async (source) => {
      claims.claimOverridePublish(TASK);
      await defer();
      await resolveHold('override');
      expect(await hold(source)).toBe('held');
    },
  );

  test('検証役以外の理由の保留', async () => {
    claims.claimOverridePublish(TASK);
    await defer();
    await resolveHold('override');
    expect(await hold('cli_epilogue', 'unresolved_dispute')).toBe('held');
  });
});

describe('照会の開始 → 解消 → 照会が保留を書こうとする', () => {
  test('記録なしで始めた照会は後の override で書かず、理由を記録に残す', async () => {
    const result = await inquireThen(() => resolveHold('override'));
    expect(result.outcome).toBe('cas_lost');
    expect(await written()).toBe(false);
    const [refused] = await records(REFUSED);
    expect(JSON.parse(String(refused?.metadata ?? '{}'))).toMatchObject({
      source: 'merge_watcher',
      reason: 'resolved_after_inquiry_start',
    });
  });

  test('公開が待っている間に応答が届いても書かない', async () => {
    const result = await inquireThen(async () => {
      claims.claimOverridePublish(TASK);
      await resolveHold('override');
    });
    expect(result.outcome).toBe('cas_lost');
    expect(await written()).toBe(false);
    expect(await records(REFUSED)).toHaveLength(1);
  });

  test('merge_watcher の照会中の override では書かない（完了判定の入口から）', async () => {
    // Lands before the eligibility judgement even starts: only the value the
    // completion check read first can tell.
    afterVerifyRecordRead = () => resolveHold('override');
    expect(await verifierConfirmedForCompletion(TASK, 'merge_watcher')).toBe(false);
    expect(afterVerifyRecordRead).toBeNull();
    expect(await written()).toBe(false);
    expect(await records(REFUSED)).toHaveLength(1);
  });

  test('照会開始後の accept でも書かない', async () => {
    await inquireThen(() => resolveHold('accept'));
    expect(await written()).toBe(false);
  });

  test('override の後に対象が変わっても古い照会は書かない', async () => {
    const binding = { verifySha256: 'old', treeId: 'old', worktreePath: '/gone' };
    await inquireThen(() => record(RESOLVED, { action: 'override', binding }));
    expect(await written()).toBe(false);
  });

  test('override の後の新しい後回しがあっても古い照会は書かず、新しい照会は自分の基準で判定する', async () => {
    await defer();
    await inquireThen(async () => {
      await resolveHold('override');
      await defer();
    });
    expect(await written()).toBe(false);
    expect(await records(REFUSED)).toHaveLength(1);

    answerRun = null;
    const fresh = await holdIfVerifierIneligible({ taskId: TASK, source: 'merge_watcher' });
    expect(fresh.outcome).toBe('held');
    expect(await written()).toBe(true);
  });

  test('書き込みを開く直前に override が入っても書かない', async () => {
    beforeWrite = () => resolveHold('override');
    expect(await hold('merge_watcher')).toBe('cas_lost');
    expect(await written()).toBe(false);
  });

  test('override 自身の照会も、始めた後の解消があれば書かない', async () => {
    beforeWrite = () => resolveHold('accept');
    expect(await hold('override_publish')).toBe('cas_lost');
    expect(await written()).toBe(false);
  });

  test('同じミリ秒の解除でも書かない', async () => {
    // The row's updatedAt and every record's createdAt stay at one instant.
    await defer();
    beforeWrite = () => resolveHold('override');
    expect(await hold('merge_watcher')).toBe('cas_lost');
    expect(await written()).toBe(false);
  });

  test('時刻を読めなくても override 後は書かない', async () => {
    updatedAtDown = true;
    beforeWrite = () => resolveHold('override');
    expect(await hold('merge_watcher')).toBe('cas_lost');
    expect(await written()).toBe(false);
  });

  test('解消でない行の更新が割り込んだだけなら書く', async () => {
    beforeWrite = () =>
      db.task.updateMany({ where: { id: TASK }, data: { updatedAt: new Date() } });
    expect(await hold('merge_watcher')).toBe('held');
  });
});

describe('比べる値を読めないときは書かない', () => {
  test.each(['merge_watcher', 'override_publish'])(
    '基準値を読めなければ書かない（%s）',
    async (s) => {
      unreadableCause = RESOLVED;
      expect(await hold(s)).toBe('cas_lost');
      expect(await written()).toBe(false);
    },
  );

  test('解消の記録の id が読めなければ書かない', async () => {
    await resolveHold('accept');
    idLost = true;
    expect(await hold('merge_watcher')).toBe('cas_lost');
    expect(await written()).toBe(false);
  });

  test('後回しを読めなければ書かない', async () => {
    await resolveHold('override');
    unreadableCause = DEFERRED;
    expect(await hold('merge_watcher')).toBe('cas_lost');
    expect(await written()).toBe(false);
  });

  test('保留の記録を書けなければ保留もしない', async () => {
    await db.$executeRawUnsafe(
      `CREATE TRIGGER no_hold BEFORE INSERT ON WorkflowTransition WHEN NEW.cause = '${HELD}' BEGIN SELECT RAISE(ABORT, 'down'); END`,
    );
    expect(await hold('merge_watcher')).toBe('cas_lost');
    expect(await written()).toBe(false);
  });
});

describe('条件は更新の文そのものに入る', () => {
  test('Task の UPDATE が解消記録の条件を含み、updatedAt を条件にしない', async () => {
    expect(await hold('merge_watcher')).toBe('held');
    const update = queries.find((q) => /^UPDATE\s.*Task`\s+SET/.test(q));
    expect(update).toBeDefined();
    const where = (update ?? '').slice((update ?? '').indexOf(' WHERE '));
    expect(where).toContain('WorkflowTransition');
    expect(where).not.toContain('updatedAt');
  });

  test('実際の解除（clearReviewHold）の後は、解除前に始めた照会が書かない', async () => {
    await hold('merge_watcher');
    const read = (await readReviewHold(TASK))!;
    const result = await inquireThen(() =>
      clearReviewHold({ taskId: TASK, action: 'override', resolvedBy: 'u', hold: read }),
    );
    expect(result.outcome).toBe('cas_lost');
    expect(await written()).toBe(false);
  });
});
