/**
 * workflow-reconciler-question-auto-answer-fast-lane.test
 *
 * A question that only asks whether to adopt the rewritten completion criteria
 * is adopted after the short wait, through healStaleQuestionAutoAnswer; every
 * other question keeps the configured wait.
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
    toStatus: 'research_done',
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
const { FAST_LANE_WAIT_MS, PLAN_DECISION_WAIT_MS, questionWaitMs } =
  await import('./question-timeout/question-fast-lane');

const CRITERIA = {
  id: 'criteria',
  summary: '完了条件を書き換えるか',
  options: [
    { key: 'adopt', label: '推奨の完了条件に書き換える' },
    { key: 'keep', label: '今の完了条件のまま進める' },
  ],
  recommended: 'adopt',
  recommendedReason:
    '調査の点検で 2 件の指摘があり、書き直しの案はその指摘を解消するように作られています。',
};
const DESIGN = {
  id: 'design:d1',
  summary: '上限の長さ',
  options: [
    { key: 'A', label: '45分' },
    { key: 'B', label: '60分' },
  ],
  recommended: 'B',
  recommendedReason: '事例を短縮できる。',
};
const block = (...questions: object[]) =>
  `# 仕様確認\n\n\`\`\`json:options\n${JSON.stringify({ kind: 'execution_continuation', questions })}\n\`\`\``;

describe('questionWaitMs', () => {
  const FULL = 15 * MIN;
  test('only the criteria question, recommended adopt → the short wait', () => {
    expect(questionWaitMs(block(CRITERIA), FULL)).toBe(FAST_LANE_WAIT_MS);
    expect(FAST_LANE_WAIT_MS).toBe(3 * MIN);
  });

  test.each([
    ['a design question beside it', block(CRITERIA, DESIGN)],
    ['a design question alone', block(DESIGN)],
    ['recommended keep', block({ ...CRITERIA, recommended: 'keep' })],
    ['no recommendation (free text)', block({ ...CRITERIA, options: [], recommended: '' })],
    ['adopt is not among the options', block({ ...CRITERIA, options: [CRITERIA.options[1]] })],
    [
      'the adopt option needs an operator',
      block({
        ...CRITERIA,
        options: [{ ...CRITERIA.options[0], requiresOperatorAction: true }, CRITERIA.options[1]],
      }),
    ],
    ['no options block', '# 仕様確認\n\n本文だけ'],
    ['an unreadable block', '```json:options\n{not json\n```'],
  ])('%s → the configured wait', (_name, content) => {
    expect(questionWaitMs(content, FULL)).toBe(FULL);
  });

  test('a configured wait shorter than the short wait is kept', () => {
    expect(questionWaitMs(block(CRITERIA), 2 * MIN)).toBe(2 * MIN);
  });
});

// The recommendation of this question is a fixed 'revise'; 23 of 34 answers chose keep.
describe('questionWaitMs — plan-decision question', () => {
  const PD = {
    id: 'PD1',
    summary: '計画をどうするか',
    options: [
      { key: 'revise', label: '作り直す' },
      { key: 'keep', label: 'そのまま' },
    ],
    recommended: 'revise',
    recommendedReason: '食い違いがあるため。',
  };
  test('keeps the long wait when the configured wait is shorter', () => {
    expect(PLAN_DECISION_WAIT_MS).toBe(15 * MIN);
    expect(questionWaitMs(block(PD), 3 * MIN)).toBe(15 * MIN);
    expect(questionWaitMs(block(PD, DESIGN), 3 * MIN)).toBe(15 * MIN);
  });
  test('a longer configured wait is kept', () => {
    expect(questionWaitMs(block(PD), 30 * MIN)).toBe(30 * MIN);
  });
  test('other questions follow a 3-minute setting', () => {
    expect(questionWaitMs(block(DESIGN), 3 * MIN)).toBe(3 * MIN);
  });
});

describe('healStaleQuestionAutoAnswer — fast lane', () => {
  let dir: string;
  const savedDir = process.env.RAPITAS_DATA_DIR;
  const savedEnvMs = process.env.RAPITAS_QUESTION_AUTO_ANSWER_MS;
  const seed = (content: string) => {
    seedWaitingTask(db, {}, new Date(T0));
    db.files.push({ taskId: 1, fileType: 'question', content, updatedAt: new Date(T0) });
  };
  const run = (minutesAfter: number) =>
    healStaleQuestionAutoAnswer(new Date(T0 + minutesAfter * MIN));

  beforeEach(() => {
    db = createFakeDb(() => new Date(T0));
    dir = mkdtempSync(join(tmpdir(), 'qt-fast-lane-'));
    process.env.RAPITAS_DATA_DIR = dir;
    delete process.env.RAPITAS_QUESTION_AUTO_ANSWER_MS;
    writeFileSync(
      join(dir, '.question-auto-answer.json'),
      JSON.stringify({ enabled: true, enabledAt: 0, minutes: 15 }),
    );
    applyMock.mockClear();
  });
  afterEach(() => {
    if (savedEnvMs === undefined) delete process.env.RAPITAS_QUESTION_AUTO_ANSWER_MS;
    else process.env.RAPITAS_QUESTION_AUTO_ANSWER_MS = savedEnvMs;
    rmSync(dir, { recursive: true, force: true });
    if (savedDir === undefined) delete process.env.RAPITAS_DATA_DIR;
    else process.env.RAPITAS_DATA_DIR = savedDir;
  });

  test('完了条件の書き換えだけの質問は、2分では待ち、4分で adopt を採用する', async () => {
    seed(block(CRITERIA));
    expect((await run(2)).autoAnswered).toBe(0);
    expect((await run(4)).autoAnswered).toBe(1);
    expect(applyMock).toHaveBeenCalledTimes(1);
    expect(applyMock.mock.calls[0][0].selections).toEqual([
      { questionId: 'criteria', selectedKey: 'adopt' },
    ]);
    expect(db.transitions.filter((t) => t.cause === 'question_auto_adopted')).toHaveLength(1);
  });

  test('設計の質問が混じると、4分では採用せず、16分で採用する', async () => {
    seed(block(CRITERIA, DESIGN));
    expect((await run(4)).autoAnswered).toBe(0);
    expect(applyMock).not.toHaveBeenCalled();
    expect((await run(16)).autoAnswered).toBe(1);
  });

  test('ふつうの質問は、これまでどおり 14分では何もしない', async () => {
    seed(questionMd());
    expect((await run(14)).autoAnswered).toBe(0);
  });
});
