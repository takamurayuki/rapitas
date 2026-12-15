/**
 * workflow-reconciler-question-auto-answer-plan-revision.test
 *
 * Plan revision and the timeout pass (task 1654): a recommendation flagged
 * planRevision is never adopted and is notified once; when an adopted answer
 * is still routed to plan revision (e.g. by a dedicated answer path), the
 * planner is re-dispatched once (task 1310).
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
const redispatchMock = mock((_id: number) => Promise.resolve());
mock.module('../../routes/workflow/handlers/workflow-handlers-resume-redispatch', () => ({
  triggerReExecutionAfterAnswer: redispatchMock,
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

beforeEach(() => {
  redispatchMock.mockReset().mockResolvedValue(undefined);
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

const PLAN_REVISION_OPTIONS = [{ key: 'B', label: '計画を改訂する', planRevision: true }];

describe('healStaleQuestionAutoAnswer and plan revision', () => {
  test('[計画改訂] planRevision の推奨は採用せず、通知が1回だけ出る', async () => {
    seed(question({ options: PLAN_REVISION_OPTIONS }));
    expect((await run(16)).notified).toBe(1);
    expect((await run(40)).notified).toBe(0);
    expect(applyMock).not.toHaveBeenCalled();
    expect(redispatchMock).not.toHaveBeenCalled();
    expect(notifyWaitingMock).toHaveBeenCalledTimes(1);
  });

  test('採用した回答が計画改訂へ回されたら、再起動が1回だけ呼ばれる', async () => {
    seed();
    applyMock.mockResolvedValue({
      taskId: 1,
      ok: true,
      toStatus: 'research_done',
      kind: 'plan_revision',
    });
    expect((await run(16)).autoAnswered).toBe(1);
    expect(redispatchMock).toHaveBeenCalledTimes(1);
    expect(redispatchMock).toHaveBeenCalledWith(1);
  });

  test('plan_revision 以外の kind では呼ばない', async () => {
    seed();
    await run(16);
    expect(redispatchMock).not.toHaveBeenCalled();
  });

  test('再起動が reject しても自動採用は成功のまま', async () => {
    seed();
    applyMock.mockResolvedValue({
      taskId: 1,
      ok: true,
      toStatus: 'research_done',
      kind: 'plan_revision',
    });
    redispatchMock.mockRejectedValue(new Error('boom'));
    expect((await run(16)).autoAnswered).toBe(1);
  });
});
