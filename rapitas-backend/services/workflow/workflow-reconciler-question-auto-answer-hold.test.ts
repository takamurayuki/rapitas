/**
 * workflow-reconciler-question-auto-answer-hold.test
 *
 * Hold and notice cases of healStaleQuestionAutoAnswer (task 1654), split out
 * of the main test file for size: the hold of an unanswerable question, the
 * adoption cap, the one-time notice and the off switch.
 */
import { describe, test, expect, mock, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  createFakeDb,
  questionMd,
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

const question = questionMd;

let dir: string;
const savedDir = process.env.RAPITAS_DATA_DIR;
const savedEnvMs = process.env.RAPITAS_QUESTION_AUTO_ANSWER_MS;
function settings(s: { enabled?: boolean; minutes?: number; enabledAt?: number }) {
  writeFileSync(
    join(dir, '.question-auto-answer.json'),
    JSON.stringify({ enabled: true, minutes: 15, enabledAt: 0, ...s }),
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

describe('healStaleQuestionAutoAnswer — hold and notice', () => {
  test('推奨の無い質問は16分で保留（除外・記録・通知1回）、次の見回りで重ねない', async () => {
    seed(question({ recommended: '', recommendedReason: '' }));
    const result = await run(16);
    expect(result.held).toBe(1);
    expect(db.tasks[0].autoRunExcluded).toBe(true);
    expect(rows('question_held_no_recommendation')).toHaveLength(1);
    expect(notifyHeldMock).toHaveBeenCalledTimes(1);
    expect(applyMock).not.toHaveBeenCalled();

    await run(30);
    expect(rows('question_held_no_recommendation')).toHaveLength(1);
    expect(notifyHeldMock).toHaveBeenCalledTimes(1);
  });

  test('freeTextRequired の質問も保留にする', async () => {
    seed(question({ freeTextRequired: true, freeTextReason: '秘匿情報', options: [] }));
    expect((await run(16)).held).toBe(1);
    expect(db.tasks[0].autoRunExcluded).toBe(true);
  });

  test('採用が5回に達したタスクは保留にする', async () => {
    seed();
    for (let i = 0; i < 5; i++) {
      db.transitions.push({
        ...db.transitions[0],
        id: 100 + i,
        toStatus: 'plan_created',
        cause: 'question_auto_adopted',
        metadata: JSON.stringify({ pauseTransitionId: 900 + i }),
        createdAt: new Date(T0 - (i + 10) * MIN),
      });
    }
    expect((await run(16)).held).toBe(1);
    expect(applyMock).not.toHaveBeenCalled();
  });

  test('対象外の質問は時間切れで通知が1回だけ出て、次の見回りで重ねて出ない', async () => {
    seed(question({ options: [{ key: 'B', label: '再実行する', requiresOperatorAction: true }] }));
    expect((await run(16)).notified).toBe(1);
    expect(notifyWaitingMock).toHaveBeenCalledTimes(1);
    expect((await run(17)).notified).toBe(0);
    expect((await run(60)).notified).toBe(0);
    expect(notifyWaitingMock).toHaveBeenCalledTimes(1);
    expect(db.tasks[0].autoRunExcluded).toBe(false);
  });

  test('時間前の対象外の質問には通知しない', async () => {
    seed(question({ options: [{ key: 'B', label: '再実行する', mutatesGate: true }] }));
    expect((await run(14)).notified).toBe(0);
    expect(notifyWaitingMock).not.toHaveBeenCalled();
  });
});

describe('healStaleQuestionAutoAnswer — off switch', () => {
  test('OFF では採用・保留・通知をせず、復帰だけは行う', async () => {
    seed(question({ recommended: '', recommendedReason: '' }));
    await run(16);
    expect(db.tasks[0].autoRunExcluded).toBe(true);

    settings({ enabled: false });
    db.tasks[0].workflowStatus = 'draft';
    db.tasks[0].updatedAt = new Date(T0 + 20 * MIN);
    const result = await run(30);
    expect(result.released).toBe(1);
    expect(db.tasks[0].autoRunExcluded).toBe(false);
    expect(result.scanned).toBe(0);
  });

  test('OFF では推奨のある質問も採用しない', async () => {
    settings({ enabled: false });
    seed();
    expect((await run(60)).autoAnswered).toBe(0);
    expect(applyMock).not.toHaveBeenCalled();
  });
});
