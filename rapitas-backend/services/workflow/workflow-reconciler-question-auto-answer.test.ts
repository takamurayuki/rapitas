/**
 * workflow-reconciler-question-auto-answer.test
 *
 * Time-advanced cases of healStaleQuestionAutoAnswer (task 1654): the 15-minute
 * default and the configured wait, the answer carrying the recommendation's
 * reason, the `question_auto_adopted` record, and once per question round.
 * Holds and notices are in the -hold test file; which questions are in scope
 * is in the -scope test file.
 */
import { describe, test, expect, mock, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  createFakeDb,
  questionMd,
  SAMPLE_REASON,
  seedWaitingTask,
  type FakeDb,
} from './question-timeout/question-timeout.test-helpers';

const noopLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
const MIN = 60_000;
const T0 = 1_800_000_000_000;
let db: FakeDb;
const prismaProxy = new Proxy({}, { get: (_t, key) => db[key as keyof FakeDb] });

mock.module('../../config/logger', () => ({
  getBackendLogFilePath: () => '/tmp/backend.log',
  logger: noopLogger,
  createLogger: () => noopLogger,
}));
mock.module('../../config/database', () => ({
  prisma: prismaProxy,
  ensureDatabaseConnection: async () => {},
}));
const writeWorkflowFileMock = mock(() => Promise.resolve(''));
mock.module('./workflow-file-utils', () => ({ writeWorkflowFile: writeWorkflowFileMock }));
const applyMock = mock((_p: Record<string, unknown>) =>
  Promise.resolve({
    taskId: 1,
    ok: true,
    toStatus: 'plan_created',
    kind: 'execution_continuation',
  }),
);
mock.module('../../routes/workflow/handlers/workflow-handlers-resume-dispatch', () => ({
  applyQuestionAnswerByKind: applyMock,
}));
const notifyAdoptedMock = mock(() => Promise.resolve());
mock.module('../communication/notification-service', () => ({
  notifyQuestionAutoAnswered: notifyAdoptedMock,
}));
const notifyHeldMock = mock(() => Promise.resolve());
const notifyWaitingMock = mock(() => Promise.resolve());
mock.module('../communication/question-timeout-notifications', () => ({
  notifyQuestionHeld: notifyHeldMock,
  notifyQuestionWaitingHuman: notifyWaitingMock,
}));
mock.module('./question-auto-answer-override-gate', () => ({
  resolveHumanOverrideHold: () => Promise.resolve({ hold: false }),
}));
mock.module('./auto-run/parallel/theme-active-set', () => ({
  releaseThemeSlot: () => Promise.resolve('head_removed'),
}));

const { healStaleQuestionAutoAnswer } = await import('./workflow-reconciler-question-auto-answer');

const REASON = SAMPLE_REASON;
const question = questionMd;

let dir: string;
const savedDir = process.env.RAPITAS_DATA_DIR;
const savedEnvMs = process.env.RAPITAS_QUESTION_AUTO_ANSWER_MS;
function settings(s: { enabled?: boolean; minutes?: number; enabledAt?: number }) {
  writeFileSync(
    join(dir, '.question-auto-answer.json'),
    JSON.stringify({ enabled: true, enabledAt: 0, ...s }),
  );
}

/** Seed one task paused at T0 with the given question.md. */
function seed(content = question()) {
  const seeded = seedWaitingTask(db, {}, new Date(T0));
  db.files.push({ taskId: 1, fileType: 'question', content, updatedAt: new Date(T0) });
  return seeded;
}
const run = (minutesAfter: number) =>
  healStaleQuestionAutoAnswer(new Date(T0 + minutesAfter * MIN));
const rows = (cause: string) => db.transitions.filter((t) => t.cause === cause);

beforeEach(() => {
  db = createFakeDb(() => new Date(T0));
  dir = mkdtempSync(join(tmpdir(), 'qt-reconciler-'));
  process.env.RAPITAS_DATA_DIR = dir;
  delete process.env.RAPITAS_QUESTION_AUTO_ANSWER_MS;
  settings({});
  for (const m of [writeWorkflowFileMock, notifyAdoptedMock, notifyHeldMock, notifyWaitingMock]) {
    m.mockClear();
  }
  applyMock.mockReset().mockResolvedValue({
    taskId: 1,
    ok: true,
    toStatus: 'plan_created',
    kind: 'execution_continuation',
  });
});
afterEach(() => {
  if (savedEnvMs === undefined) delete process.env.RAPITAS_QUESTION_AUTO_ANSWER_MS;
  else process.env.RAPITAS_QUESTION_AUTO_ANSWER_MS = savedEnvMs;
  rmSync(dir, { recursive: true, force: true });
  if (savedDir === undefined) delete process.env.RAPITAS_DATA_DIR;
  else process.env.RAPITAS_DATA_DIR = savedDir;
});

describe('healStaleQuestionAutoAnswer — adoption', () => {
  test('既定15分: 14分では何もせず、16分で推奨を採用して question_auto_adopted を残す', async () => {
    const { pause } = seed();

    expect((await run(14)).autoAnswered).toBe(0);
    expect(applyMock).not.toHaveBeenCalled();

    const result = await run(16);
    expect(result.autoAnswered).toBe(1);
    expect(applyMock).toHaveBeenCalledTimes(1);
    const adopted = rows('question_auto_adopted');
    expect(adopted).toHaveLength(1);
    // toStatus is where the answer moved the task: back to the status before the question.
    expect(adopted[0].toStatus).toBe('plan_created');
    expect(adopted[0].fromStatus).toBe('awaiting_question');
    const meta = JSON.parse(adopted[0].metadata);
    expect(meta.pauseTransitionId).toBe(pause.id);
    expect(meta.recommended).toEqual([{ questionId: 'Q1', key: 'B' }]);
    expect(meta.recommendedReasons).toEqual([{ questionId: 'Q1', reason: REASON }]);
    expect(notifyAdoptedMock).toHaveBeenCalledTimes(1);
  });

  test('人の回答と同じ入口・同じ選択の形で送り、回答に推奨の理由が入る', async () => {
    seed();
    await run(16);
    const call = applyMock.mock.calls[0][0] as {
      actor: string;
      selections: unknown;
      answer: string;
      stopOverride?: unknown;
    };
    expect(call.actor).toBe('system');
    expect(call.selections).toEqual([{ questionId: 'Q1', selectedKey: 'B' }]);
    expect(call.answer).toContain('選択: 品質を優先する');
    expect(call.answer).toContain(`推奨の理由: Q1: ${REASON}`);
    expect(call.answer).toContain('無応答 15 分');
    expect(call.stopOverride).toBeUndefined();
  });

  test('太字の見出しだけの質問は時間切れで推奨を採用する', async () => {
    seed(question({}, '# 質問\n\n- **plan.md の該当箇所**: 既存機能チェック\n\n'));
    expect((await run(16)).autoAnswered).toBe(1);
    expect(rows('question_timeout_notified')).toHaveLength(0);
  });

  test('設定した30分: 16分では採用せず、31分で採用する', async () => {
    settings({ minutes: 30 });
    seed();
    expect((await run(16)).autoAnswered).toBe(0);
    expect((await run(31)).autoAnswered).toBe(1);
  });

  test('環境変数があれば設定より優先する', async () => {
    settings({ minutes: 240 });
    process.env.RAPITAS_QUESTION_AUTO_ANSWER_MS = String(10 * MIN);
    seed();
    expect((await run(11)).autoAnswered).toBe(1);
  });

  test('起点は有効にした時刻より前にならない（導入時の一斉処理を避ける）', async () => {
    settings({ enabledAt: T0 + 60 * MIN });
    seed();
    expect((await run(70)).autoAnswered).toBe(0);
    expect((await run(76)).autoAnswered).toBe(1);
  });

  test('猶予の2分の内に遷移があれば見送る（見張り用の記録は数えない）', async () => {
    seed();
    const near = new Date(T0 + 15 * MIN);
    db.transitions.push({
      ...db.transitions[0],
      id: 50,
      toStatus: 'question_timeout',
      cause: 'question_timeout_notified',
      metadata: '{}',
      createdAt: near,
    });
    // Only the sentinel row is inside the window: it does not hold the pass back.
    expect((await run(16)).autoAnswered).toBe(1);

    db = createFakeDb(() => new Date(T0));
    seed();
    db.transitions.push({
      ...db.transitions[0],
      id: 51,
      toStatus: 'awaiting_question',
      cause: 'description_note',
      metadata: '{}',
      createdAt: near,
    });
    db.transitions[1].toStatus = 'plan_created';
    expect((await run(16)).autoAnswered).toBe(0);
  });

  test('同じ質問の回では1回だけ採用し、新しい質問の回ではまた採用する', async () => {
    seed();
    await run(16);
    await run(40);
    expect(applyMock).toHaveBeenCalledTimes(1);

    db.transitions.push({
      ...db.transitions[0],
      id: 60,
      createdAt: new Date(T0 + 50 * MIN),
    });
    db.files[0].updatedAt = new Date(T0 + 50 * MIN);
    await run(66);
    expect(applyMock).toHaveBeenCalledTimes(2);
  });

  test('回答が409（人が先に回答）なら記録も通知もしない', async () => {
    seed();
    applyMock.mockRejectedValue(Object.assign(new Error('already answered'), { statusCode: 409 }));
    const result = await run(16);
    expect(result.autoAnswered).toBe(0);
    expect(rows('question_auto_adopted')).toHaveLength(0);
    expect(notifyAdoptedMock).not.toHaveBeenCalled();
  });
});
