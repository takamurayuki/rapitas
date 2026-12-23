/**
 * delegation-mixed.sqlite.test
 *
 * Task 2235 on a real SQLite database, through the delegation pass and the
 * production answer entry: a question mixing a criteria rewrite and a design
 * choice is answered, and a bad outcome counts for both kinds. No server, no model.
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
const dir = mkdtempSync(join(tmpdir(), 'rapitas-delegation-mixed-'));
const dbPath = join(dir, 'test.db');
const init = new Database(dbPath);
init.exec(SQLITE_INIT_SQL);
init.close();
const raw = new PrismaClient({
  datasources: { db: { url: `file:${dbPath.replaceAll('\\', '/')}` } },
});
/** Set to make the audit-record write fail, to show the marked transition is enough. */
let failAudit = false;
const db = raw.$extends({
  query: {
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
const { runDelegationPass } = await import('./delegation-pass');
const { productionApplyAnswer } = await import('./delegation-apply');
// The routes layer registers the production answer entry when it loads, as at start-up.
const { rapiDelegationRoutes } = await import('../../../routes/system/rapi-delegation.routes');
type Shadow = import('../shadow/shadow-types').ShadowDb;

afterAll(async () => {
  await raw.$disconnect();
  const target = resolve(dir);
  if (
    dirname(target) !== resolve(tmpdir()) ||
    !basename(target).startsWith('rapitas-delegation-mixed-')
  ) {
    throw Error('Unsafe test cleanup path');
  }
  rmSync(target, { recursive: true, force: true });
});
beforeEach(async () => {
  failAudit = false;
  await raw.assistantAction.deleteMany();
  await raw.activityLog.deleteMany();
  await raw.workflowTransition.deleteMany();
  await raw.workflowFileVersion.deleteMany();
  await raw.workflowFile.deleteMany();
  await raw.task.deleteMany();
});

const LONG_AGO = new Date('2026-11-01T00:00:00Z');
const BOTH = ['criteria_adoption', 'design_choice'];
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

const shadowRow = (status: 'proposed' | 'executed', taskId: number, row: { key: string }) =>
  raw.assistantAction.create({
    data: {
      capabilityId: 'supervision.shadow-answer',
      status,
      taskId,
      argumentsJson: JSON.stringify({ key: row.key }),
      resultJson: JSON.stringify(row),
    },
  });

/** Twenty judged shadow answers of `category`, all completed with no bounce. */
async function seedBaseline(category: string) {
  for (let i = 0; i < 20; i += 1) {
    const task = await raw.task.create({
      data: { title: `base ${i}`, workflowStatus: 'completed' },
    });
    const pause = await transition(task.id, 'file_saved:question', 'awaiting_question');
    await transition(task.id, 'question_resolved', 'in_progress', { sourceLabel: 'answer' });
    await transition(task.id, 'file_saved:verify', 'completed');
    await shadowRow('executed', task.id, {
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
    } as { key: string });
  }
}

const content = () =>
  reviewQuestion(
    '委任のテスト',
    ['動く', '速い'],
    {
      verdict: 'revise',
      findings: [{ index: 0, kind: 'unverifiable', problem: '作業中に確かめられない' }],
      proposed: ['動く', '速い', 'テストが通る'],
    } as Parameters<typeof reviewQuestion>[2],
    [],
    {
      sections: [],
      questions: [
        {
          id: 'design:d1',
          summary: '数え方',
          options: [
            { key: 'A', label: '単一の種類だけ数える' },
            { key: 'B', label: '混ざった回答も数える' },
          ],
          freeTextRequired: false,
          freeTextReason: null,
          recommended: 'A',
          recommendedReason: '変える範囲が小さい',
        },
      ],
    },
  );

/** A task stopped on the mixed question, with ラピ's pending draft. */
async function waitingMixedTask() {
  const task = await raw.task.create({
    data: {
      title: '委任のテスト',
      status: 'in-progress',
      workflowStatus: 'awaiting_question',
      acceptanceCriteria: JSON.stringify(['動く', '速い']),
    },
  });
  await files.writeWorkflowFile(task.id, 'question', content());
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
    selections: [
      { questionId: 'criteria', selectedKey: 'adopt', reason: '指摘を解消する' },
      { questionId: 'design:d1', selectedKey: 'A', reason: '範囲が小さい' },
    ],
    text: '',
  };
  await shadowRow('proposed', task.id, {
    version: 1,
    key: `pause:${pause.id}`,
    taskId: task.id,
    pauseTransitionId: pause.id,
    pausedAt: pause.createdAt.toISOString(),
    state: 'pending',
    questionSha256: createHash('sha256').update(stored.content).digest('hex'),
    questionIds: ['criteria', 'design:d1'],
    category: 'mixed',
    freeText: false,
    needsHuman: false,
    bodyTruncated: false,
    variants: { withKnowledge: variant, withoutKnowledge: variant },
    verdicts: null,
    closedReason: null,
    answeredAt: null,
    judgedAt: null,
  } as { key: string });
  return { taskId: task.id };
}

const pass = () =>
  runDelegationPass(db as unknown as Shadow, {
    applyAnswer: productionApplyAnswer,
    env: { RAPITAS_RAPI_DELEGATION_KINDS: BOTH.join(',') },
    isStopping: async () => false,
  });
const overview = async () => {
  const res = await rapiDelegationRoutes.handle(
    new Request('http://localhost/supervision/delegation'),
  );
  return (await res.json()) as {
    kinds: { category: string; state: string; activationId: string; recentBad: number | null }[];
  };
};
const audits = () =>
  raw.assistantAction.findMany({ where: { capabilityId: 'supervision.delegated-answer' } });

describe('delegation pass: mixed question', () => {
  test('場面1: 混ざった質問を委任の処理が適用する', async () => {
    for (const kind of BOTH) await seedBaseline(kind);
    const { taskId } = await waitingMixedTask();
    expect(await pass()).toMatchObject({ applied: 1, conflicts: 0, demoted: 0 });

    const activations = (await overview()).kinds
      .filter((k) => k.state === 'active')
      .map((k) => ({ category: k.category, activationId: k.activationId }));
    const expected = { category: 'mixed', kinds: activations };
    expect(activations.map((a) => a.category)).toEqual(BOTH);
    const resolved = await raw.workflowTransition.findFirstOrThrow({
      where: { taskId, cause: 'question_resolved' },
    });
    expect(JSON.parse(resolved.metadata).rapiDelegation).toMatchObject(expected);
    const [audit] = await audits();
    expect(JSON.parse(audit.resultJson ?? '{}')).toMatchObject(expected);

    const task = await raw.task.findUniqueOrThrow({ where: { id: taskId } });
    expect(task.workflowStatus).toBe('research_done');
    expect(JSON.parse(task.acceptanceCriteria ?? '[]')).toEqual(['動く', '速い', 'テストが通る']);
    const question = await raw.workflowFile.findFirstOrThrow({
      where: { taskId, fileType: 'question' },
    });
    expect(question.content).toContain('- design:d1: A');
    expect(question.content).toContain('種類「criteria_adoption、design_choice」');

    expect(await pass()).toMatchObject({ applied: 0 });
    expect(await audits()).toHaveLength(1);
  });

  test('場面5: 悪い結果を両方の種類に数えて降格する', async () => {
    for (const kind of BOTH) await seedBaseline(kind);
    failAudit = true;
    const first = await waitingMixedTask();
    expect(await pass()).toMatchObject({ applied: 1 });
    expect(await audits()).toHaveLength(0);
    await transition(first.taskId, 'verify_repair', 'in_progress', {}, new Date());

    const before = await overview();
    expect(before.kinds.map((k) => k.category)).toEqual([...BOTH, 'purpose_free_text']);
    expect(before.kinds.slice(0, 2).map((k) => k.recentBad)).toEqual([1, 1]);

    const second = await waitingMixedTask();
    expect(await pass()).toMatchObject({ applied: 0, demoted: 2 });
    expect((await overview()).kinds.slice(0, 2).map((k) => k.state)).toEqual([
      'demoted',
      'demoted',
    ]);
    expect(
      (await raw.task.findUniqueOrThrow({ where: { id: second.taskId } })).workflowStatus,
    ).toBe('awaiting_question');
  });
});
