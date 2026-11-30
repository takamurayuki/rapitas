/**
 * workflow-reconciler-question-auto-answer-real.test
 *
 * F4 of the task 1654 bounce: the timeout pass on a real SQLite database with
 * the REAL answer path (applyQuestionAnswerByKind is not mocked). Only the
 * notices and the agent re-dispatch are mocked. Shows that the adopted answer
 * leaves the task in the same state and with the same recorded selections as
 * a human answering the same option, that a human answer after a notice
 * resumes normally, and that a question replaced mid-answer is refused.
 */
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { installSqliteJuryHarness } from './jury-review-run.sqlite.test-helpers';
import { questionMd, SAMPLE_REASON } from './question-timeout/question-timeout.test-helpers';

const { db, dispose } = installSqliteJuryHarness();

// Mirrors every export of each mocked module (bun replaces the whole module).
const realNotifications = { ...(await import('../communication/notification-service')) };
mock.module('../communication/notification-service', () => ({
  ...realNotifications,
  notifyQuestionAutoAnswered: async () => undefined,
}));
mock.module('../communication/question-timeout-notifications', () => ({
  notifyQuestionHeld: async () => undefined,
  notifyQuestionWaitingHuman: async () => undefined,
}));
const redispatched: number[] = [];
mock.module('../../routes/workflow/handlers/workflow-handlers-resume-redispatch', () => ({
  triggerReExecutionAfterAnswer: async (id: number) => void redispatched.push(id),
  triggerRedispatchAfterResume: async (id: number) => void redispatched.push(id),
}));

const { healStaleQuestionAutoAnswer } = await import('./workflow-reconciler-question-auto-answer');
const { applyQuestionAnswerByKind } =
  await import('../../routes/workflow/handlers/workflow-handlers-resume-dispatch');
const { adoptRecommendedAnswer } = await import('./question-timeout/question-auto-adopt');
const { parseQuestionOptionsBlock } = await import('./question-options-parser');

afterAll(dispose);

const MIN = 60_000;
const savedDir = process.env.RAPITAS_DATA_DIR;
const savedEnvMs = process.env.RAPITAS_QUESTION_AUTO_ANSWER_MS;
let dir: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'qt-real-'));
  process.env.RAPITAS_DATA_DIR = dir;
  delete process.env.RAPITAS_QUESTION_AUTO_ANSWER_MS;
  writeFileSync(
    join(dir, '.question-auto-answer.json'),
    JSON.stringify({ enabled: true, minutes: 15, enabledAt: 0 }),
  );
  redispatched.length = 0;
  // Earlier cases' tasks must not be picked up by a later pass.
  await db.task.updateMany({
    where: { workflowStatus: 'awaiting_question' },
    data: { workflowStatus: 'completed' },
  });
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  if (savedDir === undefined) delete process.env.RAPITAS_DATA_DIR;
  else process.env.RAPITAS_DATA_DIR = savedDir;
  if (savedEnvMs === undefined) delete process.env.RAPITAS_QUESTION_AUTO_ANSWER_MS;
  else process.env.RAPITAS_QUESTION_AUTO_ANSWER_MS = savedEnvMs;
});

/** A task paused on a question from plan_created, as the planner leaves it. */
async function seedPaused(themeId: number | null = null, content = questionMd()) {
  const task = await db.task.create({
    data: {
      title: '質問で止まったタスク',
      status: 'in-progress',
      workflowStatus: 'awaiting_question',
      themeId,
    },
  });
  await db.workflowFile.create({
    data: {
      taskId: task.id,
      fileType: 'question',
      content,
      sha256: 'x',
      sizeBytes: content.length,
    },
  });
  const pause = await db.workflowTransition.create({
    data: {
      taskId: task.id,
      fromStatus: 'plan_created',
      toStatus: 'awaiting_question',
      actor: 'planner',
      cause: 'file_saved:question',
      metadata: JSON.stringify({ previousStatus: 'plan_created' }),
    },
  });
  return { task, pause };
}

const statusOf = async (id: number) =>
  (await db.task.findUniqueOrThrow({ where: { id } })).workflowStatus;
const answerRow = (taskId: number) =>
  db.workflowTransition.findFirst({
    where: {
      taskId,
      fromStatus: 'awaiting_question',
      NOT: [{ toStatus: 'question_timeout' }, { cause: 'question_auto_adopted' }],
    },
    orderBy: { id: 'desc' },
  });
const metaOf = (metadata: string | undefined) =>
  JSON.parse(metadata ?? '{}') as Record<string, unknown>;
// NOTE: The resume path records the answer as a `## 回答` block in question.md
// and a `question_resolved` row; it keeps no `selections` key for either actor.
const answerBlockOf = async (taskId: number) => {
  const q = await db.workflowFile.findFirstOrThrow({ where: { taskId, fileType: 'question' } });
  return q.content.slice(q.content.lastIndexOf('## 回答'));
};
const later = () => new Date(Date.now() + 16 * MIN);

describe('the timeout pass through the real answer path', () => {
  test('adopts like a human answering the same option: same status, same records, reason kept', async () => {
    const human = await seedPaused();
    await applyQuestionAnswerByKind({
      taskId: human.task.id,
      answer: '選択: 品質を優先する',
      actor: 'user',
      selections: [{ questionId: 'Q1', selectedKey: 'B' }],
    });
    const auto = await seedPaused();

    expect((await healStaleQuestionAutoAnswer(later())).autoAnswered).toBe(1);

    expect(await statusOf(auto.task.id)).toBe(await statusOf(human.task.id));
    expect(await statusOf(auto.task.id)).not.toBe('awaiting_question');
    const [autoAnswer, humanAnswer] = [
      await answerRow(auto.task.id),
      await answerRow(human.task.id),
    ];
    // Same resolved row: cause, target status and routing.
    for (const key of ['routing', 'routingReason', 'kind', 'source'] as const) {
      expect(metaOf(autoAnswer?.metadata)[key]).toEqual(metaOf(humanAnswer?.metadata)[key]);
    }
    expect(autoAnswer?.cause).toBe(humanAnswer?.cause);
    expect(autoAnswer?.toStatus).toBe(humanAnswer?.toStatus);
    expect(metaOf(autoAnswer?.metadata).recommended).toEqual([{ questionId: 'Q1', key: 'B' }]);
    // Same selection in the recorded answer; the auto one adds the recommendation's reason.
    expect(await answerBlockOf(human.task.id)).toContain('選択: 品質を優先する');
    expect(await answerBlockOf(auto.task.id)).toContain('選択: 品質を優先する');
    expect(await answerBlockOf(auto.task.id)).toContain(`推奨の理由: Q1: ${SAMPLE_REASON}`);
    const adopted = await db.workflowTransition.findMany({
      where: { taskId: auto.task.id, cause: 'question_auto_adopted' },
    });
    expect(adopted).toHaveLength(1);
    expect(adopted[0].toStatus).toBe(await statusOf(auto.task.id));
  });

  test('notified while the theme is stopped; a human answer then resumes and the pass stays quiet', async () => {
    const theme = await db.theme.create({ data: { name: `t-${Math.random()}` } });
    await db.themeAutoRun.create({ data: { themeId: theme.id, enabled: false } });
    const { task } = await seedPaused(theme.id);

    expect((await healStaleQuestionAutoAnswer(later())).notified).toBe(1);
    await applyQuestionAnswerByKind({
      taskId: task.id,
      answer: '選択: 品質を優先する',
      actor: 'user',
      selections: [{ questionId: 'Q1', selectedKey: 'B' }],
    });
    expect(await statusOf(task.id)).toBe('plan_created');
    expect((await db.task.findUniqueOrThrow({ where: { id: task.id } })).autoRunExcluded).toBe(
      false,
    );

    const before = await db.workflowTransition.count({ where: { taskId: task.id } });
    const next = await healStaleQuestionAutoAnswer(new Date(Date.now() + 40 * MIN));
    expect(next.notified + next.autoAnswered + next.held).toBe(0);
    expect(await db.workflowTransition.count({ where: { taskId: task.id } })).toBe(before);
  });

  test('a question replaced inside the answer path is refused and keeps its new body', async () => {
    const { task, pause } = await seedPaused();
    const file = await db.workflowFile.findFirstOrThrow({
      where: { taskId: task.id, fileType: 'question' },
    });
    const replaced = questionMd({}, '# 確認\nprisma/schema/task.prisma を変更してよいか\n\n');

    const attempt = adoptRecommendedAnswer(
      {
        task,
        pause,
        questionContent: file.content,
        questionUpdatedAt: file.updatedAt,
        block: parseQuestionOptionsBlock(file.content)!,
        timeoutMs: 15 * MIN,
        elapsedMinutes: 16,
      },
      {
        applyAnswer: async (params) => {
          await db.workflowFile.update({ where: { id: file.id }, data: { content: replaced } });
          return applyQuestionAnswerByKind(params);
        },
        redispatchAfterAnswer: async () => undefined,
      },
    );

    await expect(attempt).rejects.toMatchObject({ code: 'question_outdated' });
    const after = await db.workflowFile.findFirstOrThrow({ where: { id: file.id } });
    expect(after.content).toBe(replaced);
    expect(await statusOf(task.id)).toBe('awaiting_question');
    expect(
      await db.workflowTransition.count({
        where: { taskId: task.id, cause: 'question_auto_adopted' },
      }),
    ).toBe(0);
  });
});
