/**
 * delegation-pass.sqlite.test
 *
 * Task 1746 end to end on a real SQLite database, through the production answer
 * entry (applyQuestionAnswerByKind): a listed kind answers, an unlisted one does
 * not, a person who answered first wins, a worse outcome demotes the kind and
 * the demotion survives a restart, and clearing then re-listing starts a new
 * activation that does not count the old answers. No server, no model.
 */
import { afterAll, beforeEach, describe, expect, mock, setDefaultTimeout, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { PrismaClient } from '../../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../../src/generated/sqlite-init-sql';

// Real SQLite writes on a loaded Windows host exceed bun's 5s default.
setDefaultTimeout(60_000);
const dir = mkdtempSync(join(tmpdir(), 'rapitas-delegation-pass-'));
const dbPath = join(dir, 'test.db');
const init = new Database(dbPath);
init.exec(SQLITE_INIT_SQL);
init.close();
const raw = new PrismaClient({
  datasources: { db: { url: `file:${dbPath.replaceAll('\\', '/')}` } },
});
/** Set to make the audit-record write fail, to show the marked transition is enough. */
let failAudit = false;
let failThemeRead = false;
const db = raw.$extends({
  query: {
    themeAutoRun: {
      async findFirst({ args, query }) {
        if (failThemeRead) throw Error('テーマ状態を読み取れない');
        return query(args);
      },
    },
    assistantAction: {
      async create({ args, query }) {
        if (failAudit && args.data.capabilityId === 'supervision.delegated-answer')
          throw Error('audit down');
        return query(args);
      },
    },
  },
});
const noop = () => {};
const logger = { info: noop, warn: noop, error: noop, debug: noop, fatal: noop };
mock.module('../../../config/logger', () => ({ createLogger: () => logger, logger }));
mock.module('../../../config/database', () => ({ prisma: db }));
mock.module('../../../config', () => ({ prisma: db, createLogger: () => logger, logger }));
mock.module('../../../routes/workflow/handlers/workflow-handlers-resume-decision-hold', () => ({
  redispatchHeldByDecision: async () => false,
  reconcileDecisionsAfterAnswer: async () => {},
}));
mock.module('../../../routes/workflow/handlers/workflow-handlers-resume-redispatch', () => ({
  triggerRedispatchAfterResume: async () => {},
  triggerReExecutionAfterAnswer: async () => {},
}));
mock.module('../../workflow/completion-gate', () => ({
  evaluateCompletionGate: async () => {
    throw Error('not expected');
  },
  researchConcludesNoChange: () => false,
  verifyJustifiesNoChange: () => false,
}));
mock.module('../../workflow/workflow-invariants', () => ({
  checkWorkflowInvariants: async () => [],
  normalizeWorkflowStatus: (s: string) => s,
}));
mock.module('../../workflow/verify-invariant-repair', () => ({
  attemptInvariantCutoff: async () => false,
}));
mock.module('../../workflow/phase-critic', () => ({ findRecentCriticBounce: async () => null }));
mock.module('../../memory/hypothesis-from-research', () => ({
  fileHypothesesFromResearch: async () => {},
}));
mock.module('../../memory/hypothesis-from-verify', () => ({
  applyHypothesisVerdictsFromVerify: async () => {},
}));
mock.module('../../communication/notification-service', () => ({
  notifyIntakeQuestionPending: async () => {},
  notifyQuestionAutoAnswered: async () => {},
}));

const files = await import('../../workflow/workflow-file-utils');
const { computeCriteriaRevision } = await import('../../task/task-criteria-revision');
const { reviewQuestion } = await import('../../workflow/research-criteria-question');
const { applyQuestionAnswerByKind } =
  await import('../../../routes/workflow/handlers/workflow-handlers-resume-dispatch');
const { runDelegationPass } = await import('./delegation-pass');
const { productionApplyAnswer, registerDelegatedAnswerEntry } = await import('./delegation-apply');
// The routes layer registers the production answer entry when it loads, as at start-up.
await import('../../../routes/system/rapi-delegation.routes');
type Shadow = import('../shadow/shadow-types').ShadowDb;
const shadowDb = db as unknown as Shadow;

afterAll(async () => {
  await raw.$disconnect();
  const target = resolve(dir);
  if (
    dirname(target) !== resolve(tmpdir()) ||
    !basename(target).startsWith('rapitas-delegation-pass-')
  ) {
    throw Error('Unsafe test cleanup path');
  }
  rmSync(target, { recursive: true, force: true });
});
beforeEach(async () => {
  failAudit = false;
  failThemeRead = false;
  await raw.assistantAction.deleteMany();
  await raw.activityLog.deleteMany();
  await raw.workflowTransition.deleteMany();
  await raw.workflowFileVersion.deleteMany();
  await raw.workflowFile.deleteMany();
  await raw.task.deleteMany();
  await raw.themeAutoRun.deleteMany();
  await raw.theme.deleteMany();
});

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const LONG_AGO = new Date('2026-11-01T00:00:00Z');
const transition = (
  taskId: number,
  cause: string,
  toStatus: string,
  metadata: object = {},
  createdAt = LONG_AGO,
) =>
  raw.workflowTransition.create({
    data: {
      taskId,
      cause,
      toStatus,
      fromStatus: null,
      actor: 'system',
      metadata: JSON.stringify(metadata),
      createdAt,
    },
  });

/** Twenty judged shadow answers of `category`, `bad` of them followed by a bounce, the rest completed. */
async function seedBaseline(category: string, bad = 0) {
  for (let i = 0; i < 20; i += 1) {
    const task = await raw.task.create({
      data: { title: `base ${i}`, workflowStatus: 'completed' },
    });
    const pause = await transition(task.id, 'file_saved:question', 'awaiting_question');
    await raw.workflowTransition.create({
      data: {
        taskId: task.id,
        cause: 'question_resolved',
        toStatus: 'in_progress',
        actor: 'user',
        metadata: '{"sourceLabel":"answer"}',
        createdAt: LONG_AGO,
      },
    });
    await transition(
      task.id,
      i < bad ? 'verify_repair' : 'file_saved:verify',
      i < bad ? 'in_progress' : 'completed',
    );
    const row = {
      version: 1,
      key: `pause:${pause.id}`,
      taskId: task.id,
      pauseTransitionId: pause.id,
      pausedAt: LONG_AGO.toISOString(),
      state: 'judged',
      questionSha256: null,
      questionIds: ['q'],
      category,
      freeText: false,
      needsHuman: false,
      bodyTruncated: false,
      variants: null,
      verdicts: {
        withKnowledge: { verdict: 'match', reason: null },
        withoutKnowledge: { verdict: 'match', reason: null },
      },
      closedReason: null,
      answeredAt: LONG_AGO.toISOString(),
      judgedAt: LONG_AGO.toISOString(),
    };
    await raw.assistantAction.create({
      data: {
        capabilityId: 'supervision.shadow-answer',
        status: 'executed',
        taskId: task.id,
        argumentsJson: JSON.stringify({ key: row.key }),
        resultJson: JSON.stringify(row),
      },
    });
  }
}

const criteriaContent = () =>
  reviewQuestion('委任のテスト', ['動く', '速い'], {
    verdict: 'revise',
    findings: [{ index: 0, kind: 'unverifiable', problem: '作業中に確かめられない' }],
    proposed: ['動く', '速い', 'テストが通る'],
  } as Parameters<typeof reviewQuestion>[2]);

/** A task stopped on the criteria question, with ラピ's pending draft choosing `pick`. */
async function waitingCriteriaTask(pick = 'adopt') {
  const task = await raw.task.create({
    data: {
      title: '委任のテスト',
      status: 'in-progress',
      workflowStatus: 'awaiting_question',
      acceptanceCriteria: JSON.stringify(['動く', '速い']),
    },
  });
  await files.writeWorkflowFile(task.id, 'question', criteriaContent());
  const pause = await transition(
    task.id,
    'criteria_review_question',
    'awaiting_question',
    {
      previousStatus: 'research_done',
      kind: 'execution_continuation',
      findings: [],
      proposedCriteria: ['動く', '速い', 'テストが通る'],
      criteriaRevision: computeCriteriaRevision(task),
    },
    new Date(),
  );
  const stored = await raw.workflowFile.findFirstOrThrow({
    where: { taskId: task.id, fileType: 'question' },
  });
  const variant = {
    outcome: 'answered',
    reason: null,
    selections: [{ questionId: 'criteria', selectedKey: pick, reason: '指摘を解消する' }],
    text: '',
  };
  const row = {
    version: 1,
    key: `pause:${pause.id}`,
    taskId: task.id,
    pauseTransitionId: pause.id,
    pausedAt: pause.createdAt.toISOString(),
    state: 'pending',
    questionSha256: sha(stored.content),
    questionIds: ['criteria'],
    category: 'criteria_adoption',
    freeText: false,
    needsHuman: false,
    bodyTruncated: false,
    variants: { withKnowledge: variant, withoutKnowledge: variant },
    verdicts: null,
    closedReason: null,
    answeredAt: null,
    judgedAt: null,
  };
  await raw.assistantAction.create({
    data: {
      capabilityId: 'supervision.shadow-answer',
      status: 'proposed',
      taskId: task.id,
      argumentsJson: JSON.stringify({ key: row.key }),
      resultJson: JSON.stringify(row),
    },
  });
  return { taskId: task.id, pauseId: pause.id };
}

const ENV = { RAPITAS_RAPI_DELEGATION_KINDS: 'criteria_adoption' };
const pass = (env: Record<string, string> = ENV, applyAnswer = productionApplyAnswer) =>
  runDelegationPass(shadowDb, { applyAnswer, env, isStopping: async () => false });
const states = async () =>
  (
    await raw.assistantAction.findMany({
      where: { capabilityId: 'supervision.delegation-state' },
      orderBy: { id: 'asc' },
    })
  ).map((r) => JSON.parse(r.resultJson ?? '{}') as { state: string; activationId: string });
const resolvedMeta = async (taskId: number) =>
  (await raw.workflowTransition.findMany({ where: { taskId, cause: 'question_resolved' } })).map(
    (t) => JSON.parse(t.metadata),
  );

describe('delegation pass on the production answer entry', () => {
  test.each([
    ['paused_user', true, false, 0],
    ['paused_approval', true, false, 0],
    ['paused', true, false, 0],
    ['stopping', true, false, 0],
    ['running', false, false, 0],
    ['running', true, true, 0],
    ['running', true, false, 1],
    ['idle', true, false, 1],
  ] as const)(
    'テーマ %s / 有効=%s / 読取失敗=%s',
    async (status, enabled, readFailure, applied) => {
      await seedBaseline('criteria_adoption');
      const { taskId } = await waitingCriteriaTask();
      const theme = await raw.theme.create({ data: { name: '委任の停止判定' } });
      await raw.themeAutoRun.create({ data: { themeId: theme.id, status, enabled } });
      await raw.task.update({ where: { id: taskId }, data: { themeId: theme.id } });
      failThemeRead = readFailure;
      const applyAnswer = mock(productionApplyAnswer);
      const result = await pass(ENV, applyAnswer);
      expect(result.applied).toBe(applied);
      expect(applyAnswer).toHaveBeenCalledTimes(applied);
      expect(await resolvedMeta(taskId)).toHaveLength(applied);
      expect(
        await raw.assistantAction.count({
          where: { capabilityId: 'supervision.delegated-answer' },
        }),
      ).toBe(applied);
      if (applied === 0) {
        expect(result.skipped.theme_paused).toBe(1);
        expect((await raw.task.findUniqueOrThrow({ where: { id: taskId } })).workflowStatus).toBe(
          'awaiting_question',
        );
      }
    },
  );

  test('条件を足した後の質問は代理回答せず条件が残る', async () => {
    await seedBaseline('criteria_adoption');
    const { taskId } = await waitingCriteriaTask('adopt');
    const edited = JSON.stringify(['動く', '速い', '人が足した条件']);
    await raw.task.update({ where: { id: taskId }, data: { acceptanceCriteria: edited } });
    const result = await pass();
    expect(result.applied).toBe(0);
    expect(result.skipped.criteria_changed).toBe(1);
    expect(await raw.task.findUniqueOrThrow({ where: { id: taskId } })).toMatchObject({
      acceptanceCriteria: edited,
      workflowStatus: 'awaiting_question',
    });
  });

  test('a listed kind answers; the criteria rewrite is recorded as ラピ and carries the mark', async () => {
    await seedBaseline('criteria_adoption');
    const { taskId } = await waitingCriteriaTask('adopt');
    const result = await pass();
    expect(result).toMatchObject({ applied: 1, conflicts: 0, demoted: 0 });
    expect((await resolvedMeta(taskId))[0]).toMatchObject({
      rapiDelegation: { category: 'criteria_adoption' },
      sourceLabel: 'ラピの委任回答',
    });
    const adopted = await raw.workflowTransition.findFirstOrThrow({
      where: { taskId, cause: 'criteria_review_adopted' },
    });
    expect(JSON.parse(adopted.metadata)).toMatchObject({
      chosenBy: 'rapi',
      rapiDelegation: { category: 'criteria_adoption' },
    });
    const change = await raw.activityLog.findFirstOrThrow({
      where: { taskId, action: 'acceptance_criteria_changed' },
    });
    expect(JSON.parse(change.metadata ?? '{}')).toMatchObject({
      actor: 'rapi:delegation',
      after: ['動く', '速い', 'テストが通る'],
    });
    expect((await raw.task.findUniqueOrThrow({ where: { id: taskId } })).workflowStatus).toBe(
      'research_done',
    );
    expect(
      await raw.assistantAction.count({ where: { capabilityId: 'supervision.delegated-answer' } }),
    ).toBe(1);
    // A second pass finds nothing waiting and writes nothing more.
    expect(await pass()).toMatchObject({ applied: 0 });
    expect(
      await raw.assistantAction.count({ where: { capabilityId: 'supervision.delegated-answer' } }),
    ).toBe(1);
  });

  test.each([
    ['unset (initial state)', {}],
    ['another kind listed', { RAPITAS_RAPI_DELEGATION_KINDS: 'design_choice' }],
  ])('%s: the question is left to the supervisor', async (_name, env) => {
    await seedBaseline('criteria_adoption');
    const { taskId } = await waitingCriteriaTask();
    expect(await pass(env)).toMatchObject({ applied: 0 });
    expect((await raw.task.findUniqueOrThrow({ where: { id: taskId } })).workflowStatus).toBe(
      'awaiting_question',
    );
  });

  test('without the registered answer entry nothing is answered or recorded', async () => {
    await seedBaseline('criteria_adoption');
    const { taskId } = await waitingCriteriaTask();
    registerDelegatedAnswerEntry(null);
    try {
      expect(await pass()).toMatchObject({ applied: 0, conflicts: 0 });
    } finally {
      registerDelegatedAnswerEntry(async (params) =>
        (
          await import('../../../routes/workflow/handlers/workflow-handlers-resume-dispatch')
        ).applyQuestionAnswerByKind(params),
      );
    }
    expect((await raw.task.findUniqueOrThrow({ where: { id: taskId } })).workflowStatus).toBe(
      'awaiting_question',
    );
    expect(
      await raw.assistantAction.count({ where: { capabilityId: 'supervision.delegated-answer' } }),
    ).toBe(0);
  });

  test('a baseline short of 20 waits and answers nothing', async () => {
    const { taskId } = await waitingCriteriaTask();
    expect(await pass()).toMatchObject({ applied: 0 });
    expect((await states()).map((s) => s.state)).toEqual(['awaiting_baseline']);
    expect(await resolvedMeta(taskId)).toEqual([]);
  });

  test('a person who answers first wins; nothing is recorded as ラピ', async () => {
    await seedBaseline('criteria_adoption');
    const { taskId } = await waitingCriteriaTask();
    const personFirst = async (params: Parameters<typeof productionApplyAnswer>[0]) => {
      await applyQuestionAnswerByKind({
        taskId,
        actor: 'user',
        answer: 'keep',
        sourceLabel: 'answer',
        selections: [{ questionId: 'criteria', selectedKey: 'keep' }],
      });
      return productionApplyAnswer(params);
    };
    expect(await pass(ENV, personFirst)).toMatchObject({ applied: 0, conflicts: 1 });
    expect((await resolvedMeta(taskId)).some((m) => 'rapiDelegation' in m)).toBe(false);
    expect(
      await raw.assistantAction.count({ where: { capabilityId: 'supervision.delegated-answer' } }),
    ).toBe(0);
  });

  test('a worse outcome demotes, read from the mark even without the audit record, and a restart keeps it', async () => {
    await seedBaseline('criteria_adoption', 0);
    failAudit = true;
    const first = await waitingCriteriaTask();
    expect(await pass()).toMatchObject({ applied: 1 });
    expect(
      await raw.assistantAction.count({ where: { capabilityId: 'supervision.delegated-answer' } }),
    ).toBe(0);
    await transition(first.taskId, 'verify_repair', 'in_progress', {}, new Date());
    const second = await waitingCriteriaTask();
    expect(await pass()).toMatchObject({ applied: 0, demoted: 1 });
    // Restart: the same setting is read again; the kind stays demoted.
    expect(await pass()).toMatchObject({ applied: 0, demoted: 0 });
    expect((await states()).map((s) => s.state)).toEqual(['active', 'demoted']);
    expect(
      (await raw.task.findUniqueOrThrow({ where: { id: second.taskId } })).workflowStatus,
    ).toBe('awaiting_question');
  });

  test('an unreadable mark after the activation demotes', async () => {
    await seedBaseline('criteria_adoption');
    await waitingCriteriaTask();
    await pass(ENV, async () => {});
    const other = await raw.task.create({ data: { title: 'x' } });
    await transition(other.id, 'question_resolved', 'in_progress', {}, new Date());
    await raw.workflowTransition.updateMany({
      where: { taskId: other.id },
      data: { metadata: '{"rapiDelegation": oops' },
    });
    expect(await pass()).toMatchObject({ demoted: 1, applied: 0 });
  });

  test('clearing and listing again starts a new activation that does not count old answers', async () => {
    await seedBaseline('criteria_adoption');
    const first = await waitingCriteriaTask();
    await pass();
    await transition(first.taskId, 'verify_repair', 'in_progress', {}, new Date());
    await pass();
    await pass({});
    const relisted = await waitingCriteriaTask();
    const result = await pass();
    const s = await states();
    expect(s.map((x) => x.state)).toEqual(['active', 'demoted', 'cleared', 'active']);
    expect(s[3].activationId).not.toBe(s[0].activationId);
    expect(result).toMatchObject({ applied: 1, demoted: 0 });
    expect(
      (await raw.task.findUniqueOrThrow({ where: { id: relisted.taskId } })).workflowStatus,
    ).toBe('research_done');
  });
});
