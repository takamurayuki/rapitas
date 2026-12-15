/**
 * workflow-reconciler-question-auto-answer-scope.test
 *
 * Which questions healStaleQuestionAutoAnswer adopts (task 1654): every pause
 * cause goes through the same answer path, while marked recommendations,
 * protected paths and prisma/schema/, answered questions, terminal tasks and
 * a stopped theme are never adopted. Split out of the main test file.
 */
import { describe, test, expect, mock, beforeEach, afterEach } from 'bun:test';
import { createHash } from 'crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  createFakeDb,
  questionMd,
  seedWaitingTask,
  type FakeDb,
} from './question-timeout/question-timeout.test-helpers';
import { parseQuestionOptionsBlock } from './question-options-parser';
import { classifyStaleQuestion } from './question-timeout/question-timeout-classify';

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

/** What {@link adoptionReport} reads when an adoption happened. / 採用時に読む判定材料 */
interface AdoptionFacts {
  caseName: string;
  content: string;
  settingsText: string | null;
  selections: unknown;
  causes: string[];
  dataDir: string | undefined;
}

/**
 * Describe an unexpected adoption of a marked question, or null when none happened.
 * NOTE: Task 1920 — PR #2102 CI adopted all five marked rows once and never again; the
 * values below tell a lost mark (content/parse) from another path (selections, causes).
 *
 * @param autoAnswered - healStaleQuestionAutoAnswer's autoAnswered / 採用件数
 * @param facts - Inputs read at the time / その時点の入力
 * @returns JSON text for the failure message, or null / 失敗メッセージ用 JSON
 */
function adoptionReport(autoAnswered: number, facts: AdoptionFacts): string | null {
  if (autoAnswered === 0) return null;
  const block = parseQuestionOptionsBlock(facts.content);
  const recommended = (block?.questions ?? []).map((q) => {
    const option = q.options.find((o) => o.key === q.recommended);
    return {
      recommended: q.recommended,
      options: q.options.length,
      requiresOperatorAction: option?.requiresOperatorAction ?? null,
      mutatesGate: option?.mutatesGate ?? null,
      planRevision: option?.planRevision ?? null,
      planImpact: option?.planImpact ?? null,
    };
  });
  const decision = classifyStaleQuestion({
    pause: undefined,
    content: facts.content,
    themeAutoRunStopped: false,
    adoptedCount: 0,
    overrideHold: false,
  });
  return JSON.stringify({
    caseName: facts.caseName,
    autoAnswered,
    recommended,
    classifierAlone: decision.action,
    contentSha256: createHash('sha256').update(facts.content).digest('hex'),
    contentHead: facts.content.slice(0, 120),
    settings: facts.settingsText,
    selections: facts.selections,
    causes: facts.causes,
    dataDir: facts.dataDir,
  });
}

/** Settings file text, `null` when absent, a marker when unreadable (the report must still be built). */
function readSettingsText(path: string): string | null {
  if (!existsSync(path)) return null;
  try {
    return readFileSync(path, 'utf-8');
  } catch (err) {
    return `unreadable: ${String(err)}`;
  }
}

/** Fail with {@link adoptionReport} before the plain expect can hide the facts. */
function assertNotAdopted(caseName: string, autoAnswered: number) {
  const settingsPath = join(dir, '.question-auto-answer.json');
  const call = applyMock.mock.calls[0]?.[0] as { selections?: unknown } | undefined;
  const report = adoptionReport(autoAnswered, {
    caseName,
    content: db.files[0]?.content ?? '',
    settingsText: readSettingsText(settingsPath),
    selections: call?.selections ?? null,
    causes: db.transitions.map((t) => t.cause),
    dataDir: process.env.RAPITAS_DATA_DIR,
  });
  if (report) throw new Error(`marked question was adopted: ${report}`);
}

/**
 * One marked-recommendation row: seed, run the real pass, then the diagnostic, then the plain
 * expectations. Shared by the five rows so a test can drive the same path with an unmarked
 * option and see the diagnostic fire (task 1920 wiring check).
 */
async function markedCase(name: string, flag: Record<string, unknown>) {
  seed(question({ options: [{ key: 'B', label: '推奨', ...flag }] }));
  const result = await run(16);
  assertNotAdopted(name, result.autoAnswered);
  expect(result.autoAnswered).toBe(0);
  expect(result.notified).toBe(1);
  expect(applyMock).not.toHaveBeenCalled();
  expect(db.tasks[0].autoRunExcluded).toBe(false);
}

const pauseCause = (cause: string) => {
  db.transitions[0].cause = cause;
};

describe('healStaleQuestionAutoAnswer — scope', () => {
  test.each([
    'intake_question',
    'file_saved:question',
    'criteria_review_question',
    'some_other_cause',
  ])('cause %s は人の回答と同じ applyQuestionAnswerByKind で採用する', async (cause) => {
    seed();
    pauseCause(cause);
    expect((await run(16)).autoAnswered).toBe(1);
    expect(applyMock).toHaveBeenCalledTimes(1);
    const meta = JSON.parse(rows('question_auto_adopted')[0].metadata);
    expect(meta.cause).toBe(cause);
  });

  test.each([
    ['requiresOperatorAction', { requiresOperatorAction: true }],
    ['mutatesGate', { mutatesGate: true }],
    ['planRevision', { planRevision: true }],
    ['planImpact criteria', { planImpact: 'criteria' }],
    ['planImpact approach', { planImpact: 'approach' }],
  ])('推奨に %s が付いた質問は採用せず保留もしない', (name, flag) => markedCase(name, flag));

  test.each([
    ['保護パス', '`.github/workflows/ci.yml` を変更してよいか'],
    ['prisma/schema/', '`rapitas-backend/prisma/schema/task.prisma` に列を足すか'],
  ])('%s に触れる質問は採用も保留もせず通知だけ', async (_n, prose) => {
    seed(question({ recommended: '' }, `# 確認\n\n${prose}\n\n`));
    const result = await run(16);
    expect(result.notified).toBe(1);
    expect(applyMock).not.toHaveBeenCalled();
    expect(db.tasks[0].autoRunExcluded).toBe(false);
  });

  test('推奨はあるが理由が空なら採用せず通知だけ', async () => {
    seed(question({ recommendedReason: '' }));
    const result = await run(16);
    expect(result.notified).toBe(1);
    expect(applyMock).not.toHaveBeenCalled();
  });

  test('回答済み（awaiting_question でない）タスクには触れない', async () => {
    seed();
    db.tasks[0].workflowStatus = 'plan_approved';
    const result = await run(60);
    expect(result.scanned).toBe(0);
    expect(applyMock).not.toHaveBeenCalled();
  });

  test('終了済みのタスクは見送る', async () => {
    seed();
    db.tasks[0].status = 'done';
    expect((await run(60)).autoAnswered).toBe(0);
    expect(applyMock).not.toHaveBeenCalled();
  });

  test('テーマの自動実行が停止中なら採用せず通知だけ1回', async () => {
    seed();
    db.themeAutoRun.findFirst = async () => ({ enabled: false });
    expect((await run(16)).notified).toBe(1);
    expect((await run(30)).notified).toBe(0);
    expect(applyMock).not.toHaveBeenCalled();
  });

  test('人が除外済みのタスクの推奨なし質問は保留の記録を作らず通知1回', async () => {
    seedWaitingTask(db, { autoRunExcluded: true }, new Date(T0));
    db.files.push({
      taskId: 1,
      fileType: 'question',
      content: question({ recommended: '' }),
      updatedAt: new Date(T0),
    });
    expect((await run(16)).notified).toBe(1);
    expect(rows('question_held_no_recommendation')).toHaveLength(0);
    expect(notifyHeldMock).not.toHaveBeenCalled();
    expect((await run(30)).notified).toBe(0);
  });

  test('1件の失敗で他のタスクの処理は止まらない', async () => {
    seed();
    seedWaitingTask(db, { id: 2 }, new Date(T0));
    db.files.push({
      taskId: 2,
      fileType: 'question',
      content: question(),
      updatedAt: new Date(T0),
    });
    applyMock.mockImplementation((p) =>
      p.taskId === 1
        ? Promise.reject(new Error('boom'))
        : Promise.resolve({ taskId: 2, ok: true, toStatus: 'draft', kind: 'spec_change' }),
    );
    const result = await run(16);
    expect(result.scanned).toBe(2);
    expect(result.autoAnswered).toBe(1);
    expect(result.skipped).toBe(1);
  });

  test('質問本文を読めなければ、回答・保留・通知を行わない', async () => {
    seed();
    db.workflowFile.findFirst = async () => {
      throw new Error('本文の読み取り失敗');
    };
    expect(await run(16)).toMatchObject({ skipped: 1, autoAnswered: 0, held: 0, notified: 0 });
    expect(applyMock).not.toHaveBeenCalled();
  });
});

// Bounce of task 1654: F2 (a notice must not stop a later adoption) and F3 (a
// question replaced after it was read must not receive the old selection).
describe('healStaleQuestionAutoAnswer — notice vs adoption, replaced question', () => {
  test('F2: notified while the theme was stopped, adopted after it resumes, no second notice', async () => {
    seed();
    db.themeAutoRun.findFirst = async () => ({ enabled: false });
    expect((await run(16)).notified).toBe(1);
    db.themeAutoRun.findFirst = async () => ({ enabled: true });
    expect((await run(30)).autoAnswered).toBe(1);
    expect(applyMock).toHaveBeenCalledTimes(1);
    expect(notifyWaitingMock).toHaveBeenCalledTimes(1);
  });

  test('F2: a marked question is notified at 16 min and not again at 60 min', async () => {
    seed(question({ options: [{ key: 'B', label: '再実行', requiresOperatorAction: true }] }));
    expect((await run(16)).notified).toBe(1);
    expect((await run(60)).notified).toBe(0);
    expect(notifyWaitingMock).toHaveBeenCalledTimes(1);
  });

  test('F3: a question replaced after it was read gets no old selection and keeps its new body', async () => {
    seed();
    const replaced = question({}, '# 確認\nprisma/schema/task.prisma を変更してよいか\n\n');
    db.themeAutoRun.findFirst = async () => {
      db.files[0].content = replaced;
      db.files[0].updatedAt = new Date(T0 + 16 * MIN);
      return { enabled: true };
    };
    const result = await run(16);
    expect(applyMock).not.toHaveBeenCalled();
    expect(result.autoAnswered).toBe(0);
    expect(db.files[0].content).toBe(replaced);
    expect(rows('question_auto_adopted')).toHaveLength(0);
  });

  test('F3: the version read is passed to the answer path', async () => {
    const { pause } = seed();
    await run(16);
    const call = applyMock.mock.calls[0][0] as {
      expectedQuestion?: { pauseTransitionId: number; content: string };
      autoAnswer?: { noteBlock: string };
    };
    expect(call.expectedQuestion?.pauseTransitionId).toBe(pause.id);
    expect(call.expectedQuestion?.content).toBe(db.files[0].content);
    // Task 1537: the note is the answer path's to append, after it claims the slot.
    expect(call.autoAnswer?.noteBlock).toContain('## 自動採用（無応答タイムアウト）');
    expect(db.files[0].content).not.toContain('## 自動採用（無応答タイムアウト）');
  });

  test('F3: a 409 question_outdated from the answer path records and notifies nothing', async () => {
    seed();
    applyMock.mockRejectedValue(
      Object.assign(new Error('outdated'), { code: 'question_outdated' }),
    );
    expect((await run(16)).autoAnswered).toBe(0);
    expect(rows('question_auto_adopted')).toHaveLength(0);
    expect(notifyAdoptedMock).not.toHaveBeenCalled();
  });
});

describe('adoptionReport — task 1920 diagnostic', () => {
  const facts = (over: Partial<AdoptionFacts> = {}): AdoptionFacts => ({
    caseName: 'c',
    content: question({
      options: [{ key: 'B', label: '推奨', requiresOperatorAction: true }],
    }),
    settingsText: '{"enabled":true}',
    selections: [{ questionId: 'Q1', selectedKey: 'B' }],
    causes: ['intake_question'],
    dataDir: '/tmp/x',
    ...over,
  });

  test('診断は採用が起きていないとき何も投げない', () => {
    expect(adoptionReport(0, facts())).toBeNull();
  });

  test('診断は採用が起きたとき判定材料を例外に含める', () => {
    const report = JSON.parse(adoptionReport(1, facts()) as string);
    expect(report).toMatchObject({
      caseName: 'c',
      autoAnswered: 1,
      classifierAlone: 'notify',
      settings: '{"enabled":true}',
      selections: [{ questionId: 'Q1', selectedKey: 'B' }],
      causes: ['intake_question'],
      dataDir: '/tmp/x',
    });
    expect(report.contentSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(report.contentHead.length).toBeLessThanOrEqual(120);
  });

  test('診断は印 4 種を例外に含める', () => {
    const flags = { requiresOperatorAction: true, mutatesGate: true, planRevision: true };
    const content = question({
      options: [{ key: 'B', label: '推奨', ...flags, planImpact: 'criteria' }],
    });
    const report = JSON.parse(adoptionReport(1, facts({ content })) as string);
    expect(report.recommended[0]).toMatchObject({ ...flags, planImpact: 'criteria' });
  });

  test('診断は設定ファイル不在でも投げない', () => {
    const report = JSON.parse(adoptionReport(1, facts({ settingsText: null })) as string);
    expect(report.settings).toBeNull();
  });

  test('診断は選択肢が空でも投げない', () => {
    const content = question({ options: [] });
    const report = JSON.parse(adoptionReport(1, facts({ content })) as string);
    expect(report.recommended).toEqual([]);
  });
});

describe('assertNotAdopted — wired to healStaleQuestionAutoAnswer', () => {
  test('採用が起きた実行では判定材料つきで投げる', async () => {
    seed();
    const result = await run(16);
    expect(result.autoAnswered).toBe(1);
    expect(() => assertNotAdopted('wired', result.autoAnswered)).toThrow(
      /marked question was adopted: .*"caseName":"wired".*"selections"/,
    );
  });

  test('印付きで採用されなかった実行では投げない', async () => {
    seed(question({ options: [{ key: 'B', label: '推奨', mutatesGate: true }] }));
    const result = await run(16);
    expect(() => assertNotAdopted('wired', result.autoAnswered)).not.toThrow();
  });

  test('設定ファイルが読めなくても判定材料を残す', async () => {
    seed();
    const result = await run(16);
    rmSync(join(dir, '.question-auto-answer.json'), { force: true });
    mkdirSync(join(dir, '.question-auto-answer.json'));
    expect(() => assertNotAdopted('unreadable', result.autoAnswered)).toThrow(/unreadable/);
  });
});

describe('markedCase — the five marked rows reach the diagnostic', () => {
  test('印のない推奨が採用されると、5行と同じ経路が判定材料つきで失敗する', async () => {
    await expect(markedCase('wired-row', {})).rejects.toThrow(
      /marked question was adopted: .*"caseName":"wired-row","autoAnswered":1/,
    );
  });

  test('印付きの推奨では同じ経路が通る', async () => {
    await markedCase('wired-row', { planRevision: true });
  });
});
