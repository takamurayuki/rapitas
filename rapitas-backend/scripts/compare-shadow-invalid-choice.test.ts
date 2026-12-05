/**
 * compare-shadow-invalid-choice テスト（task 1793）
 *
 * 差し替えた影の回答の行で、前後の件数、比較できない案の別計上、モデルの呼び出し回数、
 * DB と根拠取得の記録に書かないことを確かめる。書き込み系のメソッドは例外を投げる。
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { createHash } from 'node:crypto';

const noop = () => {};
const logger = { info: noop, warn: noop, error: noop, debug: noop, fatal: noop };
mock.module('../config/logger', () => ({
  createLogger: () => logger,
  logger,
  getBackendLogFilePath: () => '/tmp/backend.log',
}));
mock.module('../config/database', () => ({ prisma: {} }));
mock.module('../utils/ai-client', () => ({ sendAIMessage: async () => ({ content: '' }) }));
const gather = mock(async (_t: Record<string, unknown>, _o?: Record<string, unknown>) => ({
  status: 'ok',
  units: [],
  needsHuman: false,
  withheld: [],
  missing: [],
  failedSources: [],
  recorded: false,
  text: 'K-1 過去の記録',
  belowFloor: 0,
  droppedByLimit: 0,
  droppedByChars: 0,
}));
mock.module('../services/assistant/evidence/gather-decision-evidence', () => ({
  gatherDecisionEvidence: gather,
  KNOWLEDGE_RECALL_LIMIT: 15,
  EVIDENCE_MAX_CHARS: { question: 6000, task_draft: 2000, status: 6000, coordination: 6000 },
  WITHHELD_PREFIX: '食い違いの相手を読めないため使わなかった知識: ',
}));

const { runComparison, exitCodeOf } = await import('./compare-shadow-invalid-choice');

const PAUSED = new Date('2026-12-01T00:00:00Z');
const question = (marker: string) =>
  [
    marker,
    '```json:options',
    JSON.stringify({
      kind: 'execution_continuation',
      questions: [{ id: 'criteria', summary: 's', options: [{ key: 'adopt', label: 'a' }] }],
    }),
    '```',
  ].join('\n');
const sha = (text: string) => createHash('sha256').update(text).digest('hex');

const bad = { outcome: 'escalate', reason: 'invalid_choice', selections: [], text: '' };
const ok = { outcome: 'answered', reason: null, selections: [], text: '' };

function row(taskId: number, content: string, over: Record<string, unknown> = {}) {
  return {
    version: 1,
    key: `pause:${taskId * 10}`,
    taskId,
    pauseTransitionId: taskId * 10,
    state: 'judged',
    freeText: false,
    questionSha256: sha(content),
    variants: { withKnowledge: bad, withoutKnowledge: bad },
    ...over,
  };
}

/** A DB whose write methods all throw. `versions` and `current` are keyed by task id. */
function fakeDb(
  rows: unknown[],
  files: { versions?: Record<number, string>; current?: Record<number, string> },
) {
  const write = async () => {
    throw new Error('write');
  };
  const writes = { create: write, update: write, updateMany: write, upsert: write, delete: write };
  type ByTask = { where: { taskId: number } };
  return {
    ...writes,
    $transaction: write,
    $executeRaw: write,
    assistantAction: {
      ...writes,
      findMany: async () =>
        rows.map((r, i) => ({
          id: i + 1,
          argumentsJson: null,
          resultJson: typeof r === 'string' ? r : JSON.stringify(r),
        })),
    },
    task: { ...writes, findUnique: async () => ({ themeId: 3 }) },
    workflowTransition: {
      ...writes,
      findUnique: async ({ where }: { where: { id: number } }) => ({
        taskId: where.id / 10,
        createdAt: PAUSED,
      }),
    },
    workflowFileVersion: {
      ...writes,
      findMany: async ({ where }: ByTask) => {
        const content = files.versions?.[where.taskId];
        return content ? [{ content }] : [];
      },
    },
    workflowFile: {
      ...writes,
      findFirst: async ({ where }: ByTask) => {
        const content = files.current?.[where.taskId];
        return content ? { content } : null;
      },
    },
  };
}

type Db = Parameters<typeof runComparison>[0];
const lessonsReader = async () => ({ status: 'ok' as const, text: '教訓', headings: [] });
const GOOD = '{"selections":[{"questionId":"criteria","selectedKey":"adopt"}]} 形式は {key} です';
const UNKNOWN = '{"selections":[{"questionId":"criteria","selectedKey":"Z"}]}';
const chooser = mock(async ({ prompt }: { systemPrompt: string; prompt: string }) =>
  prompt.includes('MARK-2') ? UNKNOWN : GOOD,
);

const Q1 = question('MARK-1');
const Q2 = question('MARK-2');
const ROWS = [
  row(1, Q1),
  row(2, Q2, { variants: { withKnowledge: ok, withoutKnowledge: bad } }),
  row(3, question('MARK-3'), { variants: { withKnowledge: bad, withoutKnowledge: ok } }),
  row(4, Q1, { freeText: true }),
  row(5, Q1, { state: 'pending' }),
  row(6, Q1, { variants: { withKnowledge: ok, withoutKnowledge: ok } }),
  '{broken',
];
// Task 1 is found among the old versions, task 2 in the current file, task 3 nowhere.
const FILES = { versions: { 1: Q1, 3: 'changed' }, current: { 2: Q2 } };

const run = (rows: unknown[], over: Partial<Parameters<typeof runComparison>[1]> = {}) =>
  runComparison(fakeDb(rows, FILES) as unknown as Db, {
    dryRun: false,
    chooser,
    lessonsReader,
    ...over,
  });

beforeEach(() => {
  chooser.mockClear();
  gather.mockClear();
});

describe('runComparison', () => {
  test('同じ質問を作り直して前後の件数を出し、何も書かない', async () => {
    const result = await run(ROWS);
    expect(result).toEqual({
      dryRun: false,
      targetRows: 3,
      targetDrafts: 4,
      before: 3,
      after: 1,
      answered: 2,
      notCompared: { question_not_found: 1 },
      skipped: { free_text: 2 },
      byKind: { unknown_key: 1 },
      byVariant: {
        withKnowledge: { before: 1, after: 0 },
        withoutKnowledge: { before: 2, after: 1 },
      },
      unreadableRows: 1,
    });
    expect(chooser).toHaveBeenCalledTimes(3);
    // Only the knowledge variant searches: cut off at the pause, without a recall record.
    expect(gather).toHaveBeenCalledTimes(1);
    expect(gather.mock.calls[0][0]).toMatchObject({ asOf: PAUSED, themeId: 3, taskId: 1 });
    expect(gather.mock.calls[0][1]).toMatchObject({ record: false });
    expect(exitCodeOf(result)).toBe(1);
  });

  test('モデルを呼べない案は別に数え、成功に入れず、再試行しない', async () => {
    const down = mock(async () => {
      throw new Error('down');
    });
    const result = await run([row(1, Q1)], { chooser: down });
    expect(down).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({
      before: 0,
      after: 0,
      answered: 0,
      notCompared: { model_unavailable: 2 },
    });
    expect(exitCodeOf(result)).toBe(1);
  });

  test('読み取りに失敗した行は read_failed に数え、次の行を続ける', async () => {
    const db = fakeDb([row(1, Q1), row(2, Q2)], FILES);
    db.task.findUnique = (async ({ where }: { where: { id: number } }) => {
      if (where.id === 1) throw new Error('io');
      return { themeId: 3 };
    }) as typeof db.task.findUnique;
    const result = await runComparison(db as unknown as Db, {
      dryRun: false,
      chooser,
      lessonsReader,
    });
    expect(result.notCompared).toEqual({ read_failed: 2 });
    expect(result.before).toBe(2);
  });

  test('dry-run はモデルも根拠も呼ばず対象件数だけ出す', async () => {
    const result = await run(ROWS.slice(0, 4), { dryRun: true });
    expect(result).toMatchObject({ targetRows: 3, targetDrafts: 4, before: 0, after: 0 });
    expect(chooser).not.toHaveBeenCalled();
    expect(gather).not.toHaveBeenCalled();
    expect(exitCodeOf(result)).toBe(0);
  });

  test('対象が0件、自由記述の除外だけなら終了コードは0', async () => {
    const empty = await run([]);
    expect(empty).toMatchObject({ targetRows: 0, targetDrafts: 0, before: 0, after: 0 });
    expect(exitCodeOf(empty)).toBe(0);
    const freeOnly = await run([row(4, Q1, { freeText: true })]);
    expect(freeOnly.skipped).toEqual({ free_text: 2 });
    expect(exitCodeOf(freeOnly)).toBe(0);
    expect(chooser).not.toHaveBeenCalled();
  });
});
