/**
 * workflow-reconciler-question-auto-answer — decision inbox hold (task 1537)
 *
 * A question the decision inbox leaves to a person is never closed by the
 * no-reply timeout — even when the RECOMMENDED option is unmarked and only
 * another option carries mutatesGate / requiresOperatorAction, and for a
 * security intake question with no marker at all. The check reads the task's
 * own question.md, so it holds before any inbox sync has run. A plain
 * question is still auto-adopted, and the dispatcher receives the snapshot
 * it re-checks inside its lock.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  createFakeDb,
  seedWaitingTask,
  type FakeDb,
} from './question-timeout/question-timeout.test-helpers';

const noop = () => {};
const logger = { info: noop, warn: noop, error: noop, debug: noop };
const NOW = 1_800_000_000_000;
const OLD = new Date(NOW - 2 * 60 * 60 * 1000);
const FENCE = '```';

const body = (
  options: Array<Record<string, unknown>>,
  heading = '# 確認',
  recommended = 'A',
): string =>
  `${heading}\n\n${FENCE}json:options\n${JSON.stringify({
    questions: [
      {
        id: 'Q1',
        summary: 's',
        options,
        freeTextRequired: false,
        recommended,
        recommendedReason: 'plan.md §1 による',
      },
    ],
  })}\n${FENCE}`;

const PLAIN = body([
  { key: 'A', label: 'a' },
  { key: 'B', label: 'b' },
]);
const GATE_ON_OTHER = body([
  { key: 'A', label: 'a' },
  { key: 'B', label: 'b', mutatesGate: true },
]);
const OPERATOR_ON_OTHER = body([
  { key: 'A', label: 'a' },
  { key: 'B', label: 'b', requiresOperatorAction: true },
]);
const SECURITY_INTAKE = body(
  [{ key: 'A', label: 'a' }],
  '# 仕様の確認\n\n案内文です。\n\n## 質問1: 公開範囲\n認証なしで外部公開しますか',
);

let db: FakeDb;
const prisma = new Proxy({}, { get: (_t, key) => db[key as keyof FakeDb] });
mock.module('../../config/logger', () => ({
  createLogger: () => logger,
  logger,
  getBackendLogFilePath: () => '/tmp/backend.log',
}));
mock.module('../../config/database', () => ({ prisma, ensureDatabaseConnection: async () => {} }));
const writes = mock(async () => '');
mock.module('./workflow-file-utils', () => ({ writeWorkflowFile: writes }));
const waiting = mock(async () => {});
mock.module('../communication/question-timeout-notifications', () => ({
  notifyQuestionHeld: async () => {},
  notifyQuestionWaitingHuman: waiting,
}));
mock.module('./auto-run/parallel/theme-active-set', () => ({
  releaseThemeSlot: async () => 'head_removed',
}));
const answers = mock(async (_p: Record<string, unknown>) => ({
  taskId: 1,
  ok: true,
  toStatus: 'in_progress',
  kind: 'execution_continuation',
}));
mock.module('../../routes/workflow/handlers/workflow-handlers-resume-dispatch', () => ({
  applyQuestionAnswerByKind: answers,
}));
const notices = mock(async () => {});
mock.module('../communication/notification-service', () => ({
  notifyQuestionAutoAnswered: notices,
}));
mock.module('./question-auto-answer-override-gate', () => ({
  resolveHumanOverrideHold: async () => ({ hold: false }),
}));

const { healStaleQuestionAutoAnswer } = await import('./workflow-reconciler-question-auto-answer');

let dir: string;
const savedDir = process.env.RAPITAS_DATA_DIR;
const savedEnvMs = process.env.RAPITAS_QUESTION_AUTO_ANSWER_MS;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'qt-decision-'));
  process.env.RAPITAS_DATA_DIR = dir;
  delete process.env.RAPITAS_QUESTION_AUTO_ANSWER_MS;
  writeFileSync(
    join(dir, '.question-auto-answer.json'),
    JSON.stringify({ enabled: true, minutes: 15, enabledAt: 0 }),
  );
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
  if (savedDir === undefined) delete process.env.RAPITAS_DATA_DIR;
  else process.env.RAPITAS_DATA_DIR = savedDir;
  if (savedEnvMs !== undefined) process.env.RAPITAS_QUESTION_AUTO_ANSWER_MS = savedEnvMs;
});
beforeEach(() => {
  writes.mockClear();
  answers.mockClear();
  notices.mockClear();
  waiting.mockClear();
});

/** One task waiting since OLD on the given question.md. */
function seed(content: string) {
  db = createFakeDb(() => new Date(NOW));
  const seeded = seedWaitingTask(db, { themeId: null, updatedAt: OLD }, OLD);
  const file = { id: 11, sha256: 'v1', taskId: 1, fileType: 'question', content, updatedAt: OLD };
  db.files.push(file);
  return seeded;
}

describe('no-reply auto-answer and the decision inbox', () => {
  test.each([
    ['mutatesGate on a non-recommended option', GATE_ON_OTHER],
    ['requiresOperatorAction on a non-recommended option', OPERATOR_ON_OTHER],
    ['an unmarked security intake question', SECURITY_INTAKE],
    [
      'a heavy recommendation held past the question budget',
      `${PLAIN}\n<!-- rapitas:human-hold {"questionIds":["Q1"]} -->`,
    ],
  ])('%s: no answer, no note — the question waits for a person', async (_n, content) => {
    seed(content);
    const r = await healStaleQuestionAutoAnswer(new Date(NOW));
    expect(r).toMatchObject({ scanned: 1, autoAnswered: 0, notified: 1, held: 0 });
    expect(answers).not.toHaveBeenCalled();
    expect(writes).not.toHaveBeenCalled();
    expect(notices).not.toHaveBeenCalled();
    expect(waiting).toHaveBeenCalledTimes(1);
  });

  test('a plain question is still auto-adopted, handing the dispatcher its snapshot', async () => {
    const { pause } = seed(PLAIN);
    const r = await healStaleQuestionAutoAnswer(new Date(NOW));
    expect(r.autoAnswered).toBe(1);
    expect(answers).toHaveBeenCalledTimes(1);
    const params = answers.mock.calls[0]![0] as {
      actor: string;
      autoAnswer: Record<string, unknown>;
    };
    expect(params.actor).toBe('system');
    expect(params.autoAnswer).toMatchObject({
      pauseTransitionId: pause.id,
      file: { id: 11, sha256: 'v1' },
      taskUpdatedAt: OLD,
    });
    expect(String(params.autoAnswer.noteBlock)).toContain('自動採用');
    // The note is the dispatcher's to write, after it claims the slot — not here.
    expect(writes).not.toHaveBeenCalled();
    expect(notices).toHaveBeenCalledTimes(1);
  });

  test('a dispatcher conflict (question replaced, or a person answered first) is a skip', async () => {
    seed(PLAIN);
    answers.mockImplementationOnce(async () => {
      throw Object.assign(new Error('stale'), { code: 'auto_answer_stale' });
    });
    const r = await healStaleQuestionAutoAnswer(new Date(NOW));
    expect(r).toMatchObject({ scanned: 1, autoAnswered: 0, skipped: 1 });
    expect(notices).not.toHaveBeenCalled();
  });
});
