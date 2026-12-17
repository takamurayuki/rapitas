/**
 * screen-mock-timeout.test
 *
 * The screen-mock question is never adopted by the stale-question timeout, and
 * never answered under delegation (#1913). Boundary-table row 3, through the
 * existing entry healStaleQuestionAutoAnswer with the time moved to 16 minutes.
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
import {
  buildFailureQuestion,
  buildGeneratingQuestion,
  buildScreenMockQuestion,
  type ScreenMockMeta,
} from './screen-mock-question';
import { buildSingleQuestion } from './screen-mock-single';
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
const { classifyStaleQuestion } = await import('../question-timeout/question-timeout-classify');

const mocks = [1, 2, 3].map((n) => ({
  id: `mock-${n}`,
  summary: `案${n}`,
  html: `<!doctype html><p>${n}</p>`,
}));
const base: ScreenMockMeta = {
  round: 1,
  state: 'ready',
  questionId: 'screen-mock-r1',
  mocks,
  rejections: [],
};
const questions: Record<ScreenMockMeta['state'], string> = {
  ready: buildScreenMockQuestion(base, 'タスク'),
  generating: buildGeneratingQuestion(1, 'タスク'),
  failed: buildFailureQuestion(1, 'timeout', 'タスク'),
};

let dir: string;
const savedDir = process.env.RAPITAS_DATA_DIR;
function seed(content: string) {
  const { pause } = seedWaitingTask(db, { workflowStatus: 'awaiting_question' }, new Date(T0));
  pause.cause = 'screen_mock_question';
  pause.fromStatus = 'research_done';
  pause.metadata = JSON.stringify({
    previousStatus: 'research_done',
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

describe('screen mock question — timeout', () => {
  it('heal at 16 minutes adopts nothing', async () => {
    for (const state of ['ready', 'generating', 'failed'] as const) {
      db = createFakeDb(() => new Date(T0));
      seed(questions[state]);
      expect((await run(16)).autoAnswered).toBe(0);
      expect((await run(240)).autoAnswered).toBe(0);
      expect(applyMock).not.toHaveBeenCalled();
      expect(db.transitions.filter((t) => t.cause === 'question_auto_adopted')).toHaveLength(0);
    }
  });

  it('the marks are what holds it: the same question with a recommendation and no marks is adopted', async () => {
    seed(unmarked(questions.ready));
    expect((await run(16)).autoAnswered).toBe(1);
    expect(applyMock).toHaveBeenCalledTimes(1);
  });

  it('a recommendation alone does not get it adopted while every option is marked', async () => {
    seed(
      questions.ready.replace(
        /"freeTextRequired":false/,
        '"freeTextRequired":false,"recommended":"mock-1","recommendedReason":"x"',
      ),
    );
    expect((await run(16)).autoAnswered).toBe(0);
    expect(applyMock).not.toHaveBeenCalled();
  });
});

describe('screen mock question — delegation', () => {
  it('is never answered under delegation', () => {
    const content = questions.ready;
    const verdict = judgeDelegationEligibility({
      activeKinds: new Set(['design_choice', 'criteria_adoption', 'free_text_goal']),
      pauseCause: 'screen_mock_question',
      questionKind: 'execution_continuation',
      content,
      shadow: {
        state: 'pending',
        questionSha256: createHash('sha256').update(content).digest('hex'),
        bodyTruncated: false,
        variants: [] as never,
      },
      task: { autoRunExcluded: false, stopping: false, themePaused: false },
    });
    expect(verdict.ok).toBe(false);
  });
});

// #1965: the one-mock check, with the largest comments the answer step lets through.
const element = {
  path: Array(40).fill(7),
  tag: 'abcdefghij12',
  text: 'あ'.repeat(120),
  outer: '<div>' + 'い'.repeat(300) + '</div>',
};
const bigComment = {
  text: 'う'.repeat(1000),
  target: {
    rect: { x: 1, y: 2, w: 3, h: 4 },
    doc: { w: 100, h: 200 },
    partial: true,
    more: 9,
    elements: Array.from({ length: 10 }, () => element),
  },
};
const singleMeta = (comments: unknown[]): ScreenMockMeta =>
  ({
    round: 2,
    state: 'ready',
    questionId: 'screen-mock-r2',
    mocks: [
      { id: 'mock-1', summary: '1枚', html: '<!doctype html><p>' + 'え'.repeat(8000) + '</p>' },
    ],
    rejections: [],
    variant: 'single',
    baseRound: 1,
    sourceKey: 'mock-2',
    comments,
  }) as ScreenMockMeta;
const classifyInput = (content: string) => ({
  content,
  themeAutoRunStopped: false,
  adoptedCount: 0,
  overrideHold: false,
});

describe('one-mock check question — timeout', () => {
  it('single question never adopts', async () => {
    const content = buildSingleQuestion(singleMeta([bigComment]), 'タスク');
    for (const minutes of [16, 240, 100_000]) {
      db = createFakeDb(() => new Date(T0));
      seed(content);
      expect((await run(minutes)).autoAnswered).toBe(0);
    }
    expect(applyMock).not.toHaveBeenCalled();
    // With a recommendation added, the marks alone still hold it.
    const recommended = content.replace(
      /"freeTextRequired":false/,
      '"freeTextRequired":false,"recommended":"proceed","recommendedReason":"x"',
    );
    expect(classifyStaleQuestion(classifyInput(recommended)).action).not.toBe('adopt');
    expect(classifyStaleQuestion(classifyInput(content)).action).not.toBe('adopt');
    // The same question with the marks removed is what would be adopted: the marks hold it.
    db = createFakeDb(() => new Date(T0));
    seed(unmarked(content));
    expect((await run(16)).autoAnswered).toBe(1);
  });

  it('is never answered under delegation', () => {
    const content = buildSingleQuestion(singleMeta([bigComment]), 'タスク');
    const verdict = judgeDelegationEligibility({
      activeKinds: new Set(['design_choice', 'criteria_adoption', 'free_text_goal']),
      pauseCause: 'screen_mock_question',
      questionKind: 'execution_continuation',
      content,
      shadow: {
        state: 'pending',
        questionSha256: createHash('sha256').update(content).digest('hex'),
        bodyTruncated: false,
        variants: [] as never,
      },
      task: { autoRunExcluded: false, stopping: false, themePaused: false },
    });
    expect(verdict.ok).toBe(false);
  });

  it('max size body classifies under one second', () => {
    // 40 comments is the most a conversation can hold: 20 per answer, 40 in all.
    const content = buildSingleQuestion(singleMeta(Array(40).fill(bigComment)), 'タスク');
    expect(content.length).toBeGreaterThan(250_000);
    const started = performance.now();
    const decision = classifyStaleQuestion(classifyInput(content));
    expect(performance.now() - started).toBeLessThan(1000);
    expect(decision.action).not.toBe('adopt');
  });
});
