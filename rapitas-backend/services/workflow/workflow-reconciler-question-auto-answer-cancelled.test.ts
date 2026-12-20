/**
 * workflow-reconciler-question-auto-answer-cancelled.test
 *
 * An unanswered question on a cancelled task is never adopted on timeout
 * (task 1928). Runs the real healStaleQuestionAutoAnswer, not a status constant.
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
mock.module('./workflow-file-utils', () => ({ writeWorkflowFile: () => Promise.resolve('') }));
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
mock.module('../communication/notification-service', () => ({
  notifyQuestionAutoAnswered: () => Promise.resolve(),
}));
mock.module('../communication/question-timeout-notifications', () => ({
  notifyQuestionHeld: () => Promise.resolve(),
  notifyQuestionWaitingHuman: () => Promise.resolve(),
}));
mock.module('./question-auto-answer-override-gate', () => ({
  resolveHumanOverrideHold: () => Promise.resolve({ hold: false }),
}));
mock.module('./auto-run/parallel/theme-active-set', () => ({
  releaseThemeSlot: () => Promise.resolve('head_removed'),
}));

const { healStaleQuestionAutoAnswer } = await import('./workflow-reconciler-question-auto-answer');

let dir: string;
const savedDir = process.env.RAPITAS_DATA_DIR;

beforeEach(() => {
  db = createFakeDb(() => new Date(T0));
  dir = mkdtempSync(join(tmpdir(), 'qt-cancelled-'));
  process.env.RAPITAS_DATA_DIR = dir;
  writeFileSync(
    join(dir, '.question-auto-answer.json'),
    JSON.stringify({ enabled: true, enabledAt: 0 }),
  );
  applyMock.mockClear();
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  if (savedDir === undefined) delete process.env.RAPITAS_DATA_DIR;
  else process.env.RAPITAS_DATA_DIR = savedDir;
});

function seed(status: string) {
  seedWaitingTask(db, { status }, new Date(T0));
  db.files.push({
    taskId: 1,
    fileType: 'question',
    content: questionMd(),
    updatedAt: new Date(T0),
  });
}
const run = () => healStaleQuestionAutoAnswer(new Date(T0 + 16 * MIN));

describe('healStaleQuestionAutoAnswer and cancelled tasks', () => {
  test('question auto-answer skips a cancelled task', async () => {
    seed('cancelled');
    const result = await run();
    expect(result.autoAnswered).toBe(0);
    expect(result.skipped).toBe(1);
    expect(applyMock).not.toHaveBeenCalled();
  });

  test('question auto-answer still adopts for a task that is not cancelled', async () => {
    seed('in-progress');
    expect((await run()).autoAnswered).toBe(1);
  });
});
