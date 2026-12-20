/**
 * delegation-theme-pause.sqlite.test
 *
 * Task 1746, decision D5 on a real SQLite database: a theme paused after the
 * delegation pass chose a question, but before the answer is confirmed, keeps
 * the question waiting with nothing written. A person's answer is still
 * confirmed on a paused theme. Also the table of the shared pause rule.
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
const dir = mkdtempSync(join(tmpdir(), 'rapitas-delegation-theme-'));
const dbPath = join(dir, 'test.db');
const init = new Database(dbPath);
init.exec(SQLITE_INIT_SQL);
init.close();
const raw = new PrismaClient({
  datasources: { db: { url: `file:${dbPath.replaceAll('\\', '/')}` } },
});
/** Set to make every later theme read fail. */
let failThemeRead = false;
/** Set to make the criteria version read fail. */
let failCriteriaRead = false;
const db = raw.$extends({
  query: {
    task: {
      async findUnique({ args, query }) {
        if (failCriteriaRead && args.select?.goals) throw Error('完了条件を読み取れない');
        return query(args);
      },
    },
    themeAutoRun: {
      async findFirst({ args, query }) {
        if (failThemeRead) throw Error('テーマ状態を読み取れない');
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
const { productionApplyAnswer } = await import('./delegation-apply');
const { isThemeHeldForDelegation } = await import('../../workflow/delegated-answer-theme-gate');
await import('../../../routes/system/rapi-delegation.routes');
type Shadow = import('../shadow/shadow-types').ShadowDb;
type Params = Parameters<typeof productionApplyAnswer>[0];

afterAll(async () => {
  await raw.$disconnect();
  const target = resolve(dir);
  if (
    dirname(target) !== resolve(tmpdir()) ||
    !basename(target).startsWith('rapitas-delegation-theme-')
  ) {
    throw Error('Unsafe test cleanup path');
  }
  rmSync(target, { recursive: true, force: true });
});
beforeEach(async () => {
  failThemeRead = false;
  failCriteriaRead = false;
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
      actor: 'system',
      metadata: JSON.stringify(metadata),
      createdAt,
    },
  });

/** Twenty settled shadow answers of `category`, all completed: the baseline. */
async function seedBaseline(category: string) {
  for (let i = 0; i < 20; i += 1) {
    const task = await raw.task.create({
      data: { title: `base ${i}`, workflowStatus: 'completed' },
    });
    const pause = await transition(task.id, 'file_saved:question', 'awaiting_question');
    await transition(task.id, 'question_resolved', 'in_progress', { sourceLabel: 'answer' });
    await transition(task.id, 'file_saved:verify', 'completed');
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

const designContent = () => {
  const block = {
    kind: 'execution_continuation',
    questions: [
      {
        id: 'q1',
        summary: '方式',
        options: [
          { key: 'A', label: '方式A', consequence: '方式Aで進める' },
          { key: 'B', label: '方式B', consequence: '方式Bで進める' },
        ],
        freeTextRequired: false,
        freeTextReason: null,
        recommended: 'B',
        recommendedReason: '計画の方針どおり',
      },
    ],
  };
  return `# 実装フェーズからの質問\n\n実装の方式を選んでください。\n\n\`\`\`json:options\n${JSON.stringify(block, null, 2)}\n\`\`\`\n`;
};

/** The two stop shapes delegation answers, with ラピ's pending draft. */
const SHAPES = {
  criteria: {
    category: 'criteria_adoption',
    cause: 'criteria_review_question',
    previousStatus: 'research_done',
    content: criteriaContent,
    selection: { questionId: 'criteria', selectedKey: 'adopt' },
  },
  design: {
    category: 'design_choice',
    cause: 'file_saved:question',
    previousStatus: 'in_progress',
    content: designContent,
    selection: { questionId: 'q1', selectedKey: 'B' },
  },
} as const;
type Shape = keyof typeof SHAPES;

/** A task of a running theme, stopped on the `shape` question. */
async function waitingTask(shape: Shape) {
  const s = SHAPES[shape];
  await seedBaseline(s.category);
  const theme = await raw.theme.create({ data: { name: '委任の停止判定' } });
  await raw.themeAutoRun.create({ data: { themeId: theme.id, status: 'running', enabled: true } });
  const task = await raw.task.create({
    data: {
      title: '委任のテスト',
      status: 'in-progress',
      workflowStatus: 'awaiting_question',
      themeId: theme.id,
      acceptanceCriteria: JSON.stringify(['動く', '速い']),
    },
  });
  await files.writeWorkflowFile(task.id, 'question', s.content());
  const pause = await transition(
    task.id,
    s.cause,
    'awaiting_question',
    {
      previousStatus: s.previousStatus,
      kind: 'execution_continuation',
      ...(shape === 'criteria' && {
        proposedCriteria: ['動く', '速い', 'テストが通る'],
        criteriaRevision: computeCriteriaRevision(task),
      }),
    },
    new Date(),
  );
  const stored = await raw.workflowFile.findFirstOrThrow({
    where: { taskId: task.id, fileType: 'question' },
  });
  const variant = {
    outcome: 'answered',
    reason: null,
    selections: [{ ...s.selection, reason: '計画の方針どおり' }],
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
    questionIds: [s.selection.questionId],
    category: s.category,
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
  const before = await raw.task.findUniqueOrThrow({ where: { id: task.id } });
  return { taskId: task.id, themeId: theme.id, before, question: stored.content };
}

/** One pass whose answer entry runs `between` after the choice and before the production entry. */
const passWith = async (
  shape: Shape,
  between: (themeId: number) => Promise<void>,
  themeId: number,
) => {
  const seen: Params[] = [];
  const result = await runDelegationPass(db as unknown as Shadow, {
    env: { RAPITAS_RAPI_DELEGATION_KINDS: SHAPES[shape].category },
    isStopping: async () => false,
    applyAnswer: async (params) => {
      seen.push(params);
      await between(themeId);
      return productionApplyAnswer(params);
    },
  });
  return { result, seen };
};

/** Everything a confirmed answer would have written for the task. */
async function written(taskId: number) {
  return {
    resolved: await raw.workflowTransition.count({ where: { taskId, cause: 'question_resolved' } }),
    criteriaChanged: await raw.activityLog.count({
      where: { taskId, action: 'acceptance_criteria_changed' },
    }),
    audits: await raw.assistantAction.count({
      where: { capabilityId: 'supervision.delegated-answer' },
    }),
  };
}

const pauseTheme =
  (status: string, enabled = true) =>
  async (themeId: number) => {
    await raw.themeAutoRun.updateMany({ where: { themeId }, data: { status, enabled } });
  };

describe('isThemeHeldForDelegation', () => {
  test.each([
    ['行なし', null, false],
    ['enabled=false', { enabled: false, status: 'running' }, true],
    ['stopping', { enabled: true, status: 'stopping' }, true],
    ['paused', { enabled: true, status: 'paused' }, true],
    ['paused_user', { enabled: true, status: 'paused_user' }, true],
    ['paused_approval', { enabled: true, status: 'paused_approval' }, true],
    ['running', { enabled: true, status: 'running' }, false],
    ['idle', { enabled: true, status: 'idle' }, false],
  ] as const)('%s', (_name, run, held) => {
    expect(isThemeHeldForDelegation(run)).toBe(held);
  });
});

describe('a theme paused between the choice and the confirmation', () => {
  test.each([
    ['criteria', 'paused_user', true],
    ['criteria', 'paused_approval', true],
    ['criteria', 'stopping', true],
    ['criteria', 'running', false],
    ['design', 'paused_user', true],
    ['design', 'running', false],
  ] as const)('%s / テーマ %s → 停止扱い=%p', async (shape, status, held) => {
    const { taskId, themeId, before, question } = await waitingTask(shape);
    const { result, seen } = await passWith(shape, pauseTheme(status), themeId);
    expect(seen).toHaveLength(1);
    expect(seen[0].requireThemeRunning).toBe(true);
    const after = await raw.task.findUniqueOrThrow({ where: { id: taskId } });
    const rows = await written(taskId);
    if (held) {
      expect(result).toMatchObject({ applied: 0, conflicts: 1 });
      expect(rows).toEqual({ resolved: 0, criteriaChanged: 0, audits: 0 });
      expect(after.workflowStatus).toBe('awaiting_question');
      expect(after.updatedAt.getTime()).toBe(before.updatedAt.getTime());
      expect(after.acceptanceCriteria).toBe(before.acceptanceCriteria);
      const file = await raw.workflowFile.findFirstOrThrow({
        where: { taskId, fileType: 'question' },
      });
      expect(file.content).toBe(question);
    } else {
      expect(result).toMatchObject({ applied: 1, conflicts: 0 });
      expect(rows.resolved).toBe(1);
      expect(rows.audits).toBe(1);
      expect(after.workflowStatus).not.toBe('awaiting_question');
    }
  });

  test('disabled between the choice and the confirmation: nothing written', async () => {
    const { taskId, themeId } = await waitingTask('criteria');
    const { result } = await passWith('criteria', pauseTheme('running', false), themeId);
    expect(result.applied).toBe(0);
    expect(await written(taskId)).toEqual({ resolved: 0, criteriaChanged: 0, audits: 0 });
  });

  test('the theme cannot be read at the confirmation: nothing written, retried later', async () => {
    const { taskId, themeId, before } = await waitingTask('criteria');
    const { result } = await passWith(
      'criteria',
      async () => {
        failThemeRead = true;
      },
      themeId,
    );
    expect(result.applied).toBe(0);
    expect(await written(taskId)).toEqual({ resolved: 0, criteriaChanged: 0, audits: 0 });
    const after = await raw.task.findUniqueOrThrow({ where: { id: taskId } });
    expect(after.workflowStatus).toBe('awaiting_question');
    expect(after.updatedAt.getTime()).toBe(before.updatedAt.getTime());
  });

  test('a person still answers on a paused theme', async () => {
    const { taskId, themeId } = await waitingTask('criteria');
    await pauseTheme('paused_user')(themeId);
    await applyQuestionAnswerByKind({
      taskId,
      actor: 'user',
      answer: '採用する',
      selections: [{ questionId: 'criteria', selectedKey: 'adopt' }],
    });
    expect((await written(taskId)).resolved).toBe(1);
    expect((await raw.task.findUniqueOrThrow({ where: { id: taskId } })).workflowStatus).not.toBe(
      'awaiting_question',
    );
  });
});

test('完了条件の版を読み取れなければ代理回答せず何も書かない', async () => {
  const { taskId, themeId, before } = await waitingTask('criteria');
  failCriteriaRead = true;
  const { result, seen } = await passWith('criteria', async () => {}, themeId);
  expect(result).toMatchObject({ applied: 0, skipped: { criteria_changed: 1 } });
  expect(seen).toEqual([]);
  expect(await written(taskId)).toEqual({ resolved: 0, criteriaChanged: 0, audits: 0 });
  expect(await raw.task.findUniqueOrThrow({ where: { id: taskId } })).toEqual(before);
});
