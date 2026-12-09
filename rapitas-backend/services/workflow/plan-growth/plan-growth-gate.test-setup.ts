/**
 * plan-growth-gate.test-setup
 *
 * Test-only: the real SQLite database, the doubles (AI client, redispatch,
 * dependency link failure, growth-read failure) and the seeding helpers shared
 * by the plan-growth-gate tests. Import it before the module under test.
 */
import { mock } from 'bun:test';
import { createHash } from 'node:crypto';
import { installSqliteJuryHarness } from '../jury-review-run.sqlite.test-helpers';

export const { db, dispose } = installSqliteJuryHarness();

/** Switches the tests flip. */
export const ctl = {
  failGrowthRead: false,
  verdict: 'not_purpose_defect',
  aiCalls: 0,
  failLinkOnce: false,
  failPlanRead: false,
  failBaselineWrite: false,
  failKeptWrite: false,
};

const timelineEvent = new Proxy(db.timelineEvent, {
  get(target, prop, receiver) {
    if (prop === 'create' && ctl.failBaselineWrite) {
      return async (args: Parameters<typeof db.timelineEvent.create>[0]) => {
        if (args.data.eventType === 'plan_growth_baseline') throw new Error('基準書き込み失敗');
        return target.create(args);
      };
    }
    if (prop === 'findMany' && ctl.failGrowthRead) {
      return async () => {
        throw new Error('db down');
      };
    }
    return Reflect.get(target, prop, receiver);
  },
});
// NOTE: Built per access: tests replace db.workflowTransition, so a delegate captured at load would hide their double.
const failingTransition = () =>
  new Proxy(db.workflowTransition, {
    get(target, prop, receiver) {
      if (prop === 'create') {
        return async (args: Parameters<typeof db.workflowTransition.create>[0]) => {
          if (args.data.cause === 'plan_growth_kept') throw new Error('kept write failed');
          return target.create(args);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
const workflowFile = new Proxy(db.workflowFile, {
  get(target, prop, receiver) {
    if (prop === 'findUnique') {
      return async (args: Parameters<typeof db.workflowFile.findUnique>[0]) => {
        if (ctl.failPlanRead) throw new Error('計画本文のDB照会失敗');
        return target.findUnique(args);
      };
    }
    return Reflect.get(target, prop, receiver);
  },
});
const prisma = new Proxy(db, {
  get: (target, prop, receiver) =>
    prop === 'timelineEvent'
      ? timelineEvent
      : prop === 'workflowFile'
        ? workflowFile
        : prop === 'workflowTransition' && ctl.failKeptWrite
          ? failingTransition()
          : Reflect.get(target, prop, receiver),
});
const noop = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../../config', () => ({
  prisma,
  ensureDatabaseConnection: async () => {},
  createLogger: () => noop,
  logger: noop,
  getDbProvider: () => 'sqlite',
  getInsensitiveMode: () => undefined,
  getProjectRoot: () => process.cwd(),
}));

const realAi = { ...(await import('../../../utils/ai-client')) };
mock.module('../../../utils/ai-client', () => ({
  ...realAi,
  getDefaultProvider: async () => 'anthropic',
  getDefaultModel: async () => 'judge-model',
  sendAIMessage: async () => {
    ctl.aiCalls += 1;
    return { content: JSON.stringify({ verdict: ctl.verdict, reason: `理由: ${ctl.verdict}` }) };
  },
}));
mock.module('../workflow-redispatch', () => ({
  REDISPATCH_DELAY_MS: 1000,
  scheduleWorkflowRedispatch: () => {},
}));
const realDeps = { ...(await import('../../task/task-dependencies')) };
mock.module('../../task/task-dependencies', () => ({
  ...realDeps,
  setPrerequisites: async (...args: Parameters<typeof realDeps.setPrerequisites>) => {
    if (ctl.failLinkOnce) {
      ctl.failLinkOnce = false;
      throw new Error('crash');
    }
    return realDeps.setPrerequisites(...args);
  },
}));

export const { evaluatePlanGrowth } = await import('./plan-growth-gate');
export const { writeWorkflowFile } = await import('../workflow-file-utils');

export const BASE = Array.from({ length: 20 }, (_, i) => `rapitas-backend/services/a/a${i}.ts`);
export const GROWN = [
  ...BASE,
  ...Array.from({ length: 7 }, (_, i) => `rapitas-backend/services/b/b${i}.ts`),
];
export const plan = (files: string[], note = '') =>
  ['# 実装計画', note, '', '## 変更予定ファイル', '', ...files.map((f) => `- \`${f}\``), ''].join(
    '\n',
  );
export const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

export async function seed(content: string, status = 'plan_created'): Promise<number> {
  const task = await db.task.create({
    data: { title: '範囲を守る', status: 'in-progress', workflowStatus: status },
  });
  await db.timelineEvent.create({
    data: {
      eventType: 'plan_growth_baseline',
      actorType: 'system',
      correlationId: `task_${task.id}`,
      payload: JSON.stringify({ sha256: sha(plan(BASE)), version: null, files: BASE }),
    },
  });
  await writeWorkflowFile(task.id, 'plan', content);
  return task.id;
}

export async function origin(taskId: number, cause: string, metadata: Record<string, unknown>) {
  await db.workflowTransition.create({
    data: {
      taskId,
      fromStatus: 'awaiting_question',
      toStatus: 'plan_created',
      actor: 'user',
      cause,
      metadata: JSON.stringify(metadata),
    },
  });
}
export const answer = (sourceLabel?: string) => ({
  ...(sourceLabel ? { sourceLabel } : {}),
  operatorAnswer: { answer: 'b も直す' },
});

export const system = { approver: 'system' as const, redispatch: false };
export const reopen = (taskId: number) =>
  db.task.update({ where: { id: taskId }, data: { workflowStatus: 'plan_created' } });
export const allowedOf = (taskId: number) =>
  db.timelineEvent.findMany({
    where: { eventType: 'plan_growth_allowed', correlationId: `task_${taskId}` },
  });

export const keptOf = (taskId: number) =>
  db.workflowTransition.findMany({ where: { taskId, cause: 'plan_growth_kept' } });
export const carvedTasksOf = (taskId: number) =>
  db.task.count({ where: { description: { startsWith: `範囲の切り出し元: #${taskId} / ` } } });

/** Reset the switches before each test. */
export function resetCtl(): void {
  ctl.verdict = 'not_purpose_defect';
  ctl.aiCalls = 0;
  ctl.failGrowthRead = false;
  ctl.failLinkOnce = false;
  ctl.failPlanRead = false;
  ctl.failBaselineWrite = false;
  ctl.failKeptWrite = false;
}
