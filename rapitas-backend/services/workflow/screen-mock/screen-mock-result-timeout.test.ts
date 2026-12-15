/**
 * screen-mock-result-timeout.test
 *
 * The result question (#1919) is never adopted by the stale-question timeout: after 16 and
 * 240 minutes nothing is adopted, and the marks on the options are what holds it. Through the
 * existing entry healStaleQuestionAutoAnswer with the time moved forward.
 */
import { describe, it, expect, mock, beforeEach, afterEach } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  createFakeDb,
  seedWaitingTask,
  type FakeDb,
} from '../question-timeout/question-timeout.test-helpers';
import { buildResultQuestion } from './screen-mock-result-question';
import { judgeDelegationEligibility } from '../../supervision/delegation/delegation-exclusion';

const noopLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
const MIN = 60_000;
const T0 = 1_800_000_000_000;
let db: FakeDb;
mock.module('../../../config/logger', () => ({
  getBackendLogFilePath: () => '/tmp/backend.log',
  logger: noopLogger,
  createLogger: () => noopLogger,
}));
mock.module('../../../config/database', () => ({
  prisma: new Proxy({}, { get: (_t, key) => db[key as keyof FakeDb] }),
  ensureDatabaseConnection: async () => {},
}));
mock.module('../workflow-file-utils', () => ({ writeWorkflowFile: async () => '' }));
const applyMock = mock((_p: Record<string, unknown>) =>
  Promise.resolve({
    taskId: 1,
    ok: true,
    toStatus: 'research_done',
    kind: 'execution_continuation',
  }),
);
mock.module('../../../routes/workflow/handlers/workflow-handlers-resume-dispatch', () => ({
  applyQuestionAnswerByKind: applyMock,
}));
mock.module('../../communication/notification-service', () => ({
  notifyQuestionAutoAnswered: async () => undefined,
}));
mock.module('../../communication/question-timeout-notifications', () => ({
  notifyQuestionHeld: async () => undefined,
  notifyQuestionWaitingHuman: async () => undefined,
}));
mock.module('../question-auto-answer-override-gate', () => ({
  resolveHumanOverrideHold: () => Promise.resolve({ hold: false }),
}));
mock.module('../auto-run/parallel/theme-active-set', () => ({
  releaseThemeSlot: () => Promise.resolve('head_removed'),
}));

const { healStaleQuestionAutoAnswer } = await import('../workflow-reconciler-question-auto-answer');

const question = buildResultQuestion(1, 'タスク', '案');

let dir: string;
const savedDir = process.env.RAPITAS_DATA_DIR;
function seed(content: string) {
  const { pause } = seedWaitingTask(db, { workflowStatus: 'awaiting_question' }, new Date(T0));
  pause.cause = 'screen_result_question';
  pause.fromStatus = 'verify_done';
  pause.metadata = JSON.stringify({
    previousStatus: 'plan_approved',
    kind: 'execution_continuation',
  });
  db.files.push({ taskId: 1, fileType: 'question', content, updatedAt: new Date(T0) });
}
const run = (minutes: number) => healStaleQuestionAutoAnswer(new Date(T0 + minutes * MIN));

beforeEach(() => {
  db = createFakeDb(() => new Date(T0));
  dir = mkdtempSync(join(tmpdir(), 'screen-mock-timeout-'));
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

/** The same question with a recommendation and no marks — what a timeout would adopt. */
function unmarked(content: string): string {
  return content.replace(/```json:options\n([\s\S]*?)```/, (_m, body: string) => {
    const block = JSON.parse(body);
    const q = block.questions[0];
    q.recommended = q.options[0].key;
    q.recommendedReason = '推奨';
    for (const o of q.options) delete o.requiresOperatorAction;
    return '```json:options\n' + JSON.stringify(block) + '\n```';
  });
}

describe('screen result question — timeout', () => {
  it('healStaleQuestionAutoAnswer adopts nothing after 16 and 240 minutes', async () => {
    seed(question);
    expect((await run(16)).autoAnswered).toBe(0);
    expect((await run(240)).autoAnswered).toBe(0);
    expect(applyMock).not.toHaveBeenCalled();
    expect(db.transitions.filter((t) => t.cause === 'question_auto_adopted')).toHaveLength(0);
  });

  it('adopts when requiresOperatorAction is removed (control)', async () => {
    seed(unmarked(question));
    expect((await run(16)).autoAnswered).toBe(1);
    expect(applyMock).toHaveBeenCalledTimes(1);
  });

  it('a recommendation alone does not get it adopted while every option is marked', async () => {
    seed(
      question.replace(
        /"freeTextRequired":false/,
        '"freeTextRequired":false,"recommended":"ok","recommendedReason":"x"',
      ),
    );
    expect((await run(16)).autoAnswered).toBe(0);
    expect(applyMock).not.toHaveBeenCalled();
  });
});

describe('screen result question — delegation', () => {
  it('is never answered under delegation', () => {
    const verdict = judgeDelegationEligibility({
      activeKinds: new Set(['design_choice', 'criteria_adoption', 'free_text_goal']),
      pauseCause: 'screen_result_question',
      questionKind: 'execution_continuation',
      content: question,
      shadow: {
        state: 'pending',
        questionSha256: createHash('sha256').update(question).digest('hex'),
        bodyTruncated: false,
        variants: [] as never,
      },
      task: { autoRunExcluded: false, stopping: false, themePaused: false },
    });
    expect(verdict.ok).toBe(false);
  });
});
