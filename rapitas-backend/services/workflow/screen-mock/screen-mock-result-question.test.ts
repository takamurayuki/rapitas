/**
 * screen-mock-result-question.test
 *
 * The check of the finished screen (#1919): when the question is raised, when the task is
 * held for a missing screenshot, and what 「このとおりでよい」 and 「直してほしい」 do.
 * Boundary-table rows 1-6 and 9-15, through gateScreenMockResult and the answer entry points.
 */
import { describe, it, expect, mock, beforeEach, afterEach } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createResultDb, pick, resultPauseMeta } from './screen-mock-result.test-helpers';

const noopLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
let db = createResultDb();
mock.module('../../../config', () => ({
  prisma: new Proxy({}, { get: (_t, key) => db.prisma[key as keyof typeof db.prisma] }),
  createLogger: () => noopLogger,
}));
mock.module('../../../config/logger', () => ({ createLogger: () => noopLogger }));
mock.module('../../../middleware/error-handler', () => ({
  ValidationError: class ValidationError extends Error {},
}));
const written: string[] = [];
let failWrite = false;
mock.module('../workflow-file-utils', () => ({
  readWorkflowFile: async () => '# verify body',
  writeWorkflowFile: async (_id: number, _t: string, body: string) => {
    if (failWrite) throw new Error('write failed');
    written.push(body);
  },
}));
const createNotification = mock(async (_p: unknown) => ({}));
const notifyPending = mock(async (_p: unknown) => ({}));
mock.module('../../communication/notification-service', () => ({
  createNotification,
  notifyIntakeQuestionPending: notifyPending,
}));
const pipeline = mock(async (_p: unknown) => ({}));
// Without a mock the diff decides (#2056, screen-mock-result-nomock.test.ts); here it has no screen.
mock.module('./screen-diff-check', () => ({ checkScreenDiff: async () => ({ kind: 'none' }) }));

const { gateScreenMockResult, RESULT_SCREENSHOT_PATH, buildResultQuestion } =
  await import('./screen-mock-result-question');
const { applyScreenMockAnswer, assertScreenMockAnswer } =
  await import('./screen-mock-result-answer');
const { readLatestFixReason } = await import('./screen-mock-store');
const { buildChosenMockSection } = await import('./screen-mock-context');
const { PNG_SIGNATURE } = await import('./screen-mock-result-image');

const receipt = { taskId: 1919, executionId: null, evaluatedUpdatedAt: new Date(1), review: {} };
const gateInput = () => ({
  taskId: 1919,
  completionReceipt: receipt as never,
  preferredBaseBranchForVerify: 'develop',
});
const causes = (cause: string) => db.rows.filter((r) => r.cause === cause);
const tick = () => new Promise((r) => setTimeout(r, 30));

let dir: string;
function shootRaw(body: Buffer) {
  mkdirSync(join(dir, '.wf-screens'), { recursive: true });
  writeFileSync(join(dir, ...RESULT_SCREENSHOT_PATH.split('/')), body);
}
/** A PNG with `bytes` bytes after its signature; 0 leaves an empty file. */
function shoot(bytes: number) {
  shootRaw(bytes === 0 ? Buffer.alloc(0) : Buffer.concat([PNG_SIGNATURE, Buffer.alloc(bytes, 1)]));
}
const answerInput = (key: string, answer = '', round = 1) => ({
  taskId: 1919,
  actor: 'user',
  answer,
  selections: pick(key, round),
  meta: resultPauseMeta(round),
  pauseId: 7,
  resumePipeline: pipeline,
});

beforeEach(() => {
  db = createResultDb();
  dir = mkdtempSync(join(tmpdir(), 'screen-result-'));
  db.state.worktreePath = dir;
  written.length = 0;
  failWrite = false;
  createNotification.mockClear();
  notifyPending.mockClear();
  pipeline.mockClear();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('gateScreenMockResult', () => {
  it('result question is not asked when no mock was chosen and no screen file changed', async () => {
    db = createResultDb({ chosenMock: false });
    db.state.worktreePath = dir;
    expect(await gateScreenMockResult(gateInput())).toBe('pass');
    expect(db.rows).toHaveLength(0);
    expect(written).toHaveLength(0);
  });

  it('asks the result question once before the PR', async () => {
    shoot(10);
    expect(await gateScreenMockResult(gateInput())).toBe('asked');
    expect(causes('screen_result_question')).toHaveLength(1);
    expect(db.state.task.workflowStatus).toBe('awaiting_question');
    expect(written[0]).toContain('このとおりでよい');
    expect(written[0]).toContain('"requiresOperatorAction":true');
    expect(notifyPending).toHaveBeenCalledTimes(1);
  });

  it('does not ask twice while the question is open', async () => {
    shoot(10);
    await gateScreenMockResult(gateInput());
    db.state.task.workflowStatus = 'verify_done';
    expect(await gateScreenMockResult(gateInput())).toBe('asked');
    expect(causes('screen_result_question')).toHaveLength(1);
  });

  it('holds and notifies when the screenshot is missing', async () => {
    expect(await gateScreenMockResult(gateInput())).toBe('held');
    expect(causes('screen_result_capture_missing')).toHaveLength(1);
    expect(causes('screen_result_question')).toHaveLength(0);
    expect(db.state.task.workflowStatus).toBe('verify_done');
    expect(createNotification).toHaveBeenCalledTimes(1);
  });

  it('treats a zero-byte screenshot as missing', async () => {
    shoot(0);
    expect(await gateScreenMockResult(gateInput())).toBe('held');
    expect(createNotification).toHaveBeenCalledTimes(1);
  });

  it('holds a JPEG saved as result.png: the window refuses it, so nobody could approve it (task 2050)', async () => {
    shootRaw(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1]));
    expect(await gateScreenMockResult(gateInput())).toBe('held');
    expect(causes('screen_result_question')).toHaveLength(0);
    expect(db.state.task.workflowStatus).toBe('verify_done');
    expect(createNotification).toHaveBeenCalledTimes(1);
  });

  it('accepts a non-empty screenshot', async () => {
    shoot(1);
    expect(await gateScreenMockResult(gateInput())).toBe('asked');
  });

  it('unreadable screenshot is treated as missing', async () => {
    // A directory at the file's path cannot be read as an image.
    mkdirSync(join(dir, ...RESULT_SCREENSHOT_PATH.split('/')), { recursive: true });
    expect(await gateScreenMockResult(gateInput())).toBe('held');
  });

  it('holds when the task has no worktree', async () => {
    db.state.worktreePath = null;
    expect(await gateScreenMockResult(gateInput())).toBe('held');
  });

  it('resolves the screenshot path with path.join on Windows', () => {
    const parts = RESULT_SCREENSHOT_PATH.split('/');
    expect(join('C:\\work', ...parts)).toMatch(/\.wf-screens[\\/]result\.png$/);
  });
});

describe('answers', () => {
  it('rejects a non-human answer', () => {
    expect(() => assertScreenMockAnswer({ ...answerInput('ok'), actor: 'system' })).toThrow();
  });

  it('fix without a reason is refused', async () => {
    for (const reason of ['', '   ', '　　']) {
      expect(() => assertScreenMockAnswer(answerInput('fix', reason))).toThrow();
    }
    await expect(applyScreenMockAnswer(answerInput('fix', '　'))).rejects.toThrow();
    expect(db.rows.filter((r) => r.cause === 'screen_result_fix')).toHaveLength(0);
  });

  it('refuses an answer to an older round and an unknown key', () => {
    expect(() =>
      assertScreenMockAnswer({
        ...answerInput('ok'),
        selections: pick('ok', 1),
        meta: resultPauseMeta(2),
      }),
    ).toThrow();
    expect(() => assertScreenMockAnswer(answerInput('mock-1'))).toThrow();
  });

  it('ok runs the commit and PR pipeline exactly once', async () => {
    shoot(10);
    await gateScreenMockResult(gateInput());
    expect(await applyScreenMockAnswer(answerInput('ok'))).toBe('confirmed');
    await tick();
    expect(pipeline).toHaveBeenCalledTimes(1);
    expect(causes('screen_result_confirmed')).toHaveLength(1);
    expect(db.state.task.workflowStatus).toBe('verify_done');
    // The pipeline asks the gate again; the confirmed mark lets it through.
    expect(await gateScreenMockResult(gateInput())).toBe('pass');
  });

  it('second ok does not run the pipeline again', async () => {
    shoot(10);
    await gateScreenMockResult(gateInput());
    await applyScreenMockAnswer(answerInput('ok'));
    await applyScreenMockAnswer(answerInput('ok'));
    await tick();
    expect(pipeline).toHaveBeenCalledTimes(1);
    expect(causes('screen_result_confirmed')).toHaveLength(1);
  });

  it('fix reason reaches the implementer and the question is asked once more', async () => {
    shoot(10);
    await gateScreenMockResult(gateInput());
    expect(await applyScreenMockAnswer(answerInput('fix', '  ボタンが右にない  '))).toBe('resume');
    expect(pipeline).not.toHaveBeenCalled();
    expect(await readLatestFixReason(1919)).toBe('ボタンが右にない');
    const implementer = await buildChosenMockSection(1919, 'implementer', 'ja');
    expect(implementer).toContain('ボタンが右にない');
    expect(await buildChosenMockSection(1919, 'planner', 'ja')).not.toContain('ボタンが右にない');
    // The rejected image is gone, so a missing new one holds the task instead of re-asking.
    expect(existsSync(join(dir, ...RESULT_SCREENSHOT_PATH.split('/')))).toBe(false);
    db.state.task.workflowStatus = 'verify_done';
    expect(await gateScreenMockResult(gateInput())).toBe('held');
    shoot(10);
    expect(await gateScreenMockResult(gateInput())).toBe('asked');
    expect(causes('screen_result_question')).toHaveLength(2);
    expect(written.at(-1)).toContain('screen-result-r2');
    expect(await readLatestFixReason(1919)).toBeNull();
  });
});

describe('partial failures', () => {
  it('a failed question body write leaves no question row, so the next gate asks again', async () => {
    shoot(10);
    failWrite = true;
    await expect(gateScreenMockResult(gateInput())).rejects.toThrow('write failed');
    expect(causes('screen_result_question')).toHaveLength(0);
    expect(db.state.task.workflowStatus).toBe('verify_done');
    failWrite = false;
    expect(await gateScreenMockResult(gateInput())).toBe('asked');
    expect(causes('screen_result_question')).toHaveLength(1);
    expect(written).toHaveLength(1);
  });

  it('an ok resent after a failed status save still runs the pipeline exactly once', async () => {
    shoot(10);
    await gateScreenMockResult(gateInput());
    const real = db.prisma.task.updateMany;
    db.prisma.task.updateMany = async () => {
      throw new Error('save failed');
    };
    await expect(applyScreenMockAnswer(answerInput('ok'))).rejects.toThrow('save failed');
    db.prisma.task.updateMany = real;
    expect(await applyScreenMockAnswer(answerInput('ok'))).toBe('confirmed');
    await applyScreenMockAnswer(answerInput('ok'));
    await tick();
    expect(causes('screen_result_confirmed')).toHaveLength(1);
    expect(db.state.task.workflowStatus).toBe('verify_done');
    expect(pipeline).toHaveBeenCalledTimes(1);
  });

  it('a screenshot that cannot be stat-ed (the worktree path is a file) holds the task', async () => {
    const file = join(dir, 'not-a-dir');
    writeFileSync(file, 'x');
    db.state.worktreePath = file;
    expect(await gateScreenMockResult(gateInput())).toBe('held');
    expect(causes('screen_result_question')).toHaveLength(0);
  });

  it('asks only once more after a fix, however often the gate runs again', async () => {
    shoot(10);
    await gateScreenMockResult(gateInput());
    await applyScreenMockAnswer(answerInput('fix', '直す'));
    shoot(10);
    db.state.task.workflowStatus = 'verify_done';
    expect(await gateScreenMockResult(gateInput())).toBe('asked');
    expect(await gateScreenMockResult(gateInput())).toBe('asked');
    expect(causes('screen_result_question')).toHaveLength(2);
    expect(written.filter((b) => b.includes('screen-result-r2'))).toHaveLength(1);
  });
});

describe('restart: the answer comes from a process that kept nothing', () => {
  it('ok after a restart runs the pipeline once, with the receipt and base branch stored on the question', async () => {
    shoot(10);
    await gateScreenMockResult({
      ...gateInput(),
      completionReceipt: { ...receipt, review: { verdict: { kind: 'no_mismatch' } } } as never,
    });
    // Nothing is held in memory: the answer reads everything from the stored question row.
    expect(await applyScreenMockAnswer(answerInput('ok'))).toBe('confirmed');
    await tick();
    expect(pipeline).toHaveBeenCalledTimes(1);
    const params = pipeline.mock.calls[0][0] as {
      taskId: number;
      savedContent: string;
      preferredBaseBranchForVerify: string | null;
      completionReceipt: { review: unknown; evaluatedUpdatedAt: Date };
    };
    expect(params).toMatchObject({
      taskId: 1919,
      savedContent: '# verify body',
      preferredBaseBranchForVerify: 'develop',
    });
    expect(params.completionReceipt.review).toEqual({ verdict: { kind: 'no_mismatch' } });
    expect(params.completionReceipt.evaluatedUpdatedAt).toBeInstanceOf(Date);
    await applyScreenMockAnswer(answerInput('ok'));
    await tick();
    expect(pipeline).toHaveBeenCalledTimes(1);
  });

  it('an ok whose status save fails leaves the task answerable; the resent ok runs once', async () => {
    shoot(10);
    await gateScreenMockResult(gateInput());
    const real = db.prisma.task.updateMany;
    db.prisma.task.updateMany = async () => {
      throw new Error('db down');
    };
    await expect(applyScreenMockAnswer(answerInput('ok'))).rejects.toThrow('db down');
    db.prisma.task.updateMany = real;
    expect(db.state.task.workflowStatus).toBe('awaiting_question');
    await tick();
    expect(pipeline).not.toHaveBeenCalled();
    await applyScreenMockAnswer(answerInput('ok'));
    await applyScreenMockAnswer(answerInput('ok'));
    await tick();
    expect(pipeline).toHaveBeenCalledTimes(1);
  });

  it('a failed lookup before the status move changes no status, so the resend still runs', async () => {
    shoot(10);
    await gateScreenMockResult(gateInput());
    const real = db.prisma.workflowTransition.findFirst;
    db.prisma.workflowTransition.findFirst = async () => {
      throw new Error('lookup failed');
    };
    await expect(applyScreenMockAnswer(answerInput('ok'))).rejects.toThrow('lookup failed');
    db.prisma.workflowTransition.findFirst = real;
    expect(db.state.task.workflowStatus).toBe('awaiting_question');
    await applyScreenMockAnswer(answerInput('ok'));
    await tick();
    expect(pipeline).toHaveBeenCalledTimes(1);
  });

  it('a re-verify with a valid receipt raises a NEW round; the old question is not patched', async () => {
    shoot(10);
    await gateScreenMockResult({ ...gateInput(), completionReceipt: undefined });
    await expect(applyScreenMockAnswer(answerInput('ok'))).rejects.toThrow('検証をやり直して');
    const oldRow = causes('screen_result_question')[0];
    const oldMeta = oldRow.metadata;
    // The re-verify save moves the task on to verify_done before the gate runs again.
    db.state.task.workflowStatus = 'verify_done';
    expect(await gateScreenMockResult(gateInput())).toBe('asked');
    expect(db.state.task.workflowStatus).toBe('awaiting_question');
    const rows = causes('screen_result_question');
    expect(rows).toHaveLength(2);
    expect(oldRow.metadata).toBe(oldMeta);
    expect(written.filter((b) => b.includes('screen-result-r2'))).toHaveLength(1);
    // The old round's answer is refused; the new round's runs the pipeline once.
    await expect(
      applyScreenMockAnswer({ ...answerInput('ok', '', 1), meta: resultPauseMeta(2) }),
    ).rejects.toThrow();
    await tick();
    expect(pipeline).not.toHaveBeenCalled();
    const ask2 = { ...answerInput('ok', '', 2), meta: resultPauseMeta(2) };
    await applyScreenMockAnswer(ask2);
    await applyScreenMockAnswer(ask2);
    await tick();
    expect(pipeline).toHaveBeenCalledTimes(1);
  });

  it('a re-verify raised again does not raise a third round once the new one has a receipt', async () => {
    shoot(10);
    await gateScreenMockResult({ ...gateInput(), completionReceipt: undefined });
    db.state.task.workflowStatus = 'verify_done';
    await gateScreenMockResult(gateInput());
    db.state.task.workflowStatus = 'verify_done';
    expect(await gateScreenMockResult(gateInput())).toBe('asked');
    expect(causes('screen_result_question')).toHaveLength(2);
  });

  it('an answered ok whose run never ran is not asked again: the next verify save passes', async () => {
    shoot(10);
    await gateScreenMockResult(gateInput());
    await applyScreenMockAnswer({ ...answerInput('ok'), resumePipeline: async () => {} });
    await tick();
    db.state.task.workflowStatus = 'verify_done';
    expect(await gateScreenMockResult(gateInput())).toBe('pass');
    expect(causes('screen_result_question')).toHaveLength(1);
  });

  it('a re-verify without a receipt leaves the receipt-less question as it is', async () => {
    shoot(10);
    await gateScreenMockResult({ ...gateInput(), completionReceipt: undefined });
    db.state.task.workflowStatus = 'verify_done';
    expect(await gateScreenMockResult({ ...gateInput(), completionReceipt: undefined })).toBe(
      'asked',
    );
    expect(causes('screen_result_question')).toHaveLength(1);
  });

  it('a question stored without a receipt is refused before any change', async () => {
    shoot(10);
    await gateScreenMockResult({ ...gateInput(), completionReceipt: undefined });
    await expect(applyScreenMockAnswer(answerInput('ok'))).rejects.toThrow('検証をやり直して');
    await tick();
    expect(pipeline).not.toHaveBeenCalled();
    expect(db.state.task.workflowStatus).toBe('awaiting_question');
    expect(causes('screen_result_confirmed')).toHaveLength(0);
  });
});

describe('question text', () => {
  it('marks every option so a timeout cannot adopt it', () => {
    const body = buildResultQuestion(1, 'タスク', '案');
    const block = JSON.parse(/```json:options\n([\s\S]*?)\n```/.exec(body)![1]);
    const options = block.questions[0].options as { requiresOperatorAction?: boolean }[];
    expect(options).toHaveLength(2);
    expect(options.every((o) => o.requiresOperatorAction === true)).toBe(true);
  });
});

describe('cause の追加（screen-mock-question.ts の import 元）', () => {
  it('keeps the old causes and routes each pause cause to its own answer module', async () => {
    const q = await import('./screen-mock-question');
    // The importers (store, settle, answer, dispatch) read these two causes unchanged.
    expect(q.SCREEN_MOCK_CAUSES.question).toBe('screen_mock_question');
    expect(q.SCREEN_MOCK_CAUSES.chosen).toBe('screen_mock_chosen');
    expect(q.isMockQuestionCause(q.SCREEN_MOCK_CAUSES.question)).toBe(true);
    expect(q.isMockQuestionCause(q.SCREEN_MOCK_CAUSES.resultQuestion)).toBe(true);
    expect(q.isMockQuestionCause('criteria_review_question')).toBe(false);
    expect(await q.loadMockAnswerModule('screen_mock_question')).toHaveProperty(
      'applyScreenMockAnswer',
    );
    expect(await q.loadMockAnswerModule('screen_result_question')).toHaveProperty(
      'applyScreenMockAnswer',
    );
    expect(await q.loadMockAnswerModule('other')).toBeNull();
  });
});
