/**
 * task-fit-autosplit.test
 *
 * Splitting by purpose without a question (#1614), through the existing entry
 * settleCriteriaFromResearch / applyCriteriaReviewSelection only, so the same
 * file runs against the code before the change and fails there: that code does
 * not read `purposes`, passes a small two-purpose task and stops a large one
 * with a question.
 *
 * NOTE: Inputs are inline on purpose — a fixture file would not exist at the
 * base commit and the red run would fail on the import instead of the verdict.
 */
import { describe, it, expect, mock, beforeEach } from 'bun:test';

type Row = Record<string, unknown>;
const ORIGINAL = 7;
let row: Row = {};
let nextId = 100;
const filed: Row[] = [];
let splitApplied: Row | null = null;
const byId = (id: number) => (id === ORIGINAL ? row : filed.find((t) => t.id === id));
const taskUpdate = mock(async (a: { where: { id: number }; data: Row }) => {
  Object.assign(byId(a.where.id) ?? {}, a.data);
  return {};
});
mock.module('../../../../config', () => ({
  prisma: {
    task: {
      findUnique: async (a: { where: { id: number } }) => byId(a.where.id) ?? null,
      findFirst: async (a: { where: { description: { contains: string } } }) =>
        filed.find((t) => String(t.description).includes(a.where.description.contains)) ?? null,
      update: taskUpdate,
    },
    workflowFile: { findFirst: async () => null },
    workflowTransition: { findFirst: async () => splitApplied },
  },
}));
mock.module('../../../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));
const written: string[] = [];
mock.module('../../workflow-file-utils', () => ({
  writeWorkflowFile: async (_id: number, _type: string, body: string) => void written.push(body),
}));
const recordTransition = mock(async (p: { cause: string; metadata: Row }) => {
  if (p.cause === 'task_fit_split_applied') splitApplied = { id: 1 };
  return undefined;
});
mock.module('../../transition-recorder', () => ({ recordTransition }));
mock.module('../../../communication/notification-service', () => ({
  notifyIntakeQuestionPending: async () => undefined,
}));
const writeTaskCriteria = mock(async (_db: unknown, _input: { next: Row }) => ({ ok: true }));
mock.module('../../../task/task-criteria-write', () => ({ writeTaskCriteria }));
const createTask = mock(async (_db: unknown, input: Row) => {
  const task = { id: nextId++, ...input };
  filed.push(task);
  return task;
});
mock.module('../../../task/task-mutations', () => ({ createTask }));
const setPrerequisites = mock(async (_id: number, ids: number[]) => ({ ok: true, ids }));
mock.module('../../../task/task-dependencies', () => ({ setPrerequisites }));

const { settleCriteriaFromResearch, applyCriteriaReviewSelection } =
  await import('../../research-criteria-review');
const { parseQuestionOptionsBlock } = await import('../../question-options-parser');

const purpose = (id: string, files: string[], criterion: string, extra: Row = {}) => ({
  id,
  title: `${id}の目的`,
  scope: `${id}の範囲`,
  files,
  acceptanceCriteria: [criterion],
  dependsOn: [],
  ...extra,
});
const block = (label: string, value: object) =>
  ['', '```json ' + label, JSON.stringify(value), '```', ''].join('\n');
const research = (fit: object, review: object = { verdict: 'ok' }) =>
  '# 調査\n' + block('criteria-review', review) + block('task-fit', fit);
const fitOf = (purposes: ReturnType<typeof purpose>[], extra: Row = {}) => ({
  plannedFiles: purposes.flatMap((p) => p.files),
  kinds: ['workflow'],
  split: [],
  openDecisions: [],
  purposes,
  ...extra,
});
const task = (criteria: string[], over: Row = {}): Row => ({
  id: ORIGINAL,
  title: '量を測って分ける',
  description: '元の説明',
  workflowStatus: 'research_done',
  acceptanceCriteria: JSON.stringify(criteria),
  themeId: 3,
  priority: 'high',
  autoRunExcluded: false,
  theme: { isDevelopment: true },
  ...over,
});
const questions = () => parseQuestionOptionsBlock(written[0] ?? '')?.questions ?? [];
const judged = () =>
  recordTransition.mock.calls.find((c) => c[0].cause === 'task_fit_judged')?.[0].metadata;
const questionMeta = () =>
  recordTransition.mock.calls.find((c) => c[0].cause === 'criteria_review_question')?.[0].metadata;

const names = (dir: string, list: string) => list.split(' ').map((n) => `${dir}/${n}`);
const BACKEND = 'rapitas-backend';
// Two purposes that touch different files: small, but two separate jobs.
const SMALL = [
  purpose('a', names(`${BACKEND}/services/alpha`, 'a.ts a.test.ts a2.ts'), 'A のテストが通る'),
  purpose('b', names(`${BACKEND}/services/beta`, 'b.ts b.test.ts b2.ts'), 'B のテストが通る'),
];
const STOP = 'stop-all.ts stop-all.test.ts kill-tree.ts kill-tree.test.ts stop-paths.ts';
const PID =
  'pid-identity.ts pid-identity.test.ts pid-registry.ts pid-registry.test.ts pid-start.ts';
const AUDIT = 'full-audit.ts full-audit.test.ts report.ts report.test.ts audit-schema.ts';
const OWNER = 'watch.cjs watch.test.cjs heartbeat.cjs heartbeat.test.cjs owner-config.cjs';
const HANDOVER = 'handover.cjs handover.test.cjs state.cjs state.test.cjs lock.cjs lock.test.cjs';
// Task 1575 as researched: 12 kill paths, 26 files, 5 independent purposes,
// spread over 5 product subsystems.
const MODEL_1575 = [
  purpose(
    'stop',
    names(`${BACKEND}/services/process-control`, STOP),
    '強制終了の経路12が共通の止める処理を通る',
    {
      scope: '強制終了の経路12を共通の止める処理に寄せる',
    },
  ),
  purpose('pid', names(`${BACKEND}/utils/process`, PID), 'PID の使い回しを拒否する'),
  purpose('audit', names(`${BACKEND}/routes/audit`, AUDIT), '全文の監査が残る'),
  purpose('owner', names('rapitas-desktop/scripts', OWNER), '持ち主を見張る'),
  purpose('handover', names('scripts', HANDOVER), '自動の再起動で引き継ぐ'),
];
const CRITERIA_1575 = MODEL_1575.map((p) => p.acceptanceCriteria[0]);
const many = (dir: string, n: number) =>
  Array.from({ length: n }, (_, i) => `rapitas-backend/services/${dir}/f${i}.ts`);

beforeEach(() => {
  row = task(['A のテストが通る', 'B のテストが通る']);
  nextId = 100;
  filed.length = 0;
  written.length = 0;
  splitApplied = null;
  for (const m of [taskUpdate, recordTransition, writeTaskCriteria, createTask, setPrerequisites]) {
    m.mockClear();
  }
});

describe('two purposes split without a question', () => {
  it('(a) files the second purpose and goes on to the plan', async () => {
    expect(await settleCriteriaFromResearch(ORIGINAL, research(fitOf(SMALL)))).toBe(false);
    expect(written).toEqual([]);
    expect(createTask).toHaveBeenCalledTimes(1);
    expect(filed[0]).toMatchObject({ title: 'bの目的', themeId: 3, priority: 'high' });
    const narrowed = writeTaskCriteria.mock.calls[0][1].next.acceptanceCriteria as string[];
    expect(narrowed[0]).toBe('A のテストが通る');
    expect(narrowed.some((c) => c.includes('300行'))).toBe(true);
  });

  it('files nothing more when the research is saved again with other ids', async () => {
    await settleCriteriaFromResearch(ORIGINAL, research(fitOf(SMALL)));
    const renamed = SMALL.map((p, i) => ({ ...p, id: `x${i}` }));
    expect(await settleCriteriaFromResearch(ORIGINAL, research(fitOf(renamed)))).toBe(false);
    expect(createTask).toHaveBeenCalledTimes(1);
    expect(judged()).toMatchObject({ result: 'split' });
    const last = recordTransition.mock.calls.filter((c) => c[0].cause === 'task_fit_judged').pop();
    expect(last?.[0].metadata).toMatchObject({ result: 'kept', keepReason: 'already_split' });
  });

  it('does not split a task a split filed', async () => {
    row = task(['A のテストが通る', 'B のテストが通る'], { description: '分割元: #3 / 2\n\n本文' });
    expect(await settleCriteriaFromResearch(ORIGINAL, research(fitOf(SMALL)))).toBe(false);
    expect(createTask).not.toHaveBeenCalled();
    expect(judged()).toMatchObject({ result: 'kept', keepReason: 'split_child' });
  });
});

describe('task 1575', () => {
  it('(b) becomes exactly five tasks: the original and four new ones', async () => {
    row = task(CRITERIA_1575);
    expect(await settleCriteriaFromResearch(ORIGINAL, research(fitOf(MODEL_1575)))).toBe(false);
    expect(createTask).toHaveBeenCalledTimes(4);
    expect(1 + filed.length).toBe(5);
    expect(filed.map((t) => t.title)).toEqual([
      'pidの目的',
      'auditの目的',
      'ownerの目的',
      'handoverの目的',
    ]);
    expect(written).toEqual([]);
  });

  it('(c) still splits when the indivisible reason is given over 25 files', async () => {
    row = task(CRITERIA_1575);
    const fit = fitOf(MODEL_1575, { indivisibleReason: '一緒でないと動かない' });
    expect(await settleCriteriaFromResearch(ORIGINAL, research(fit))).toBe(false);
    expect(1 + filed.length).toBe(5);
    expect(judged()).toMatchObject({ result: 'split', reasons: ['purposes', 'over_hard_limit'] });
  });
});

describe('kept whole with the reason recorded', () => {
  it('(d) two purposes declared indivisible under 26 files', async () => {
    const two = [
      purpose('a', many('alpha', 10), 'A のテストが通る'),
      purpose('b', many('beta', 10), 'B のテストが通る'),
    ];
    const fit = fitOf(two, { indivisibleReason: '片方だけでは動かない' });
    expect(await settleCriteriaFromResearch(ORIGINAL, research(fit))).toBe(false);
    expect(createTask).not.toHaveBeenCalled();
    expect(written).toEqual([]);
    expect(judged()).toMatchObject({
      result: 'kept',
      keepReason: 'indivisible',
      keepReasonText: '片方だけでは動かない',
    });
  });

  it('(e) one purpose with a mechanical change over 25 files', async () => {
    row = task(['同じ条件を全部に当てる']);
    const fit = fitOf([purpose('m', many('gamma', 26), '同じ条件を全部に当てる')], {
      mechanicalChange: { reason: '1種類の記録を読み飛ばす条件を各ファイルに当てる' },
    });
    expect(await settleCriteriaFromResearch(ORIGINAL, research(fit))).toBe(false);
    expect(createTask).not.toHaveBeenCalled();
    expect(written).toEqual([]);
    expect(judged()).toMatchObject({ result: 'kept', keepReason: 'mechanical' });
  });
});

describe('the record', () => {
  it('(f) keeps the stage and the four measures', async () => {
    row = task(CRITERIA_1575);
    await settleCriteriaFromResearch(ORIGINAL, research(fitOf(MODEL_1575)));
    expect(judged()).toMatchObject({
      stage: 'research',
      metrics: {
        fileCount: 26,
        independentPurposeCount: 5,
        subsystemCount: 5,
        protectedPathCount: 0,
      },
    });
  });
});

describe('order with a criteria rewrite', () => {
  const revise = {
    verdict: 'revise',
    findings: [{ index: 0, kind: 'unverifiable', problem: '確かめられない' }],
    proposed: ['A のテストが通る', 'B のテストが通る'],
  };

  it('(g) asks only the rewrite, then rewrites before it splits', async () => {
    row = task(['A を直す', 'B を直す']);
    expect(await settleCriteriaFromResearch(ORIGINAL, research(fitOf(SMALL), revise))).toBe(true);
    expect(questions().map((q) => q.id)).toEqual(['criteria']);
    const meta = questionMeta() as Row;
    expect((meta.taskFit as Row).mode).toBe('deferred');
    expect(createTask).not.toHaveBeenCalled();
    await applyCriteriaReviewSelection(ORIGINAL, meta, [
      { questionId: 'criteria', selectedKey: 'adopt' },
    ]);
    const writes = writeTaskCriteria.mock.calls.map(
      (c) => c[1].next.acceptanceCriteria as string[],
    );
    expect(writes[0]).toEqual(revise.proposed);
    expect(writes[1][0]).toBe('A のテストが通る');
    expect(createTask).toHaveBeenCalledTimes(1);
  });
});

describe('a split that fails', () => {
  it('(h) stops with the failure and the split question, and resumes from it', async () => {
    createTask.mockImplementationOnce(async () => {
      throw new Error('db down');
    });
    expect(await settleCriteriaFromResearch(ORIGINAL, research(fitOf(SMALL)))).toBe(true);
    expect(written[0]).toContain('## 自動の分割の失敗');
    expect(questions().map((q) => q.id)).toContain('split');
    const meta = questionMeta() as Row;
    await applyCriteriaReviewSelection(ORIGINAL, meta, [
      { questionId: 'split', selectedKey: 'split' },
    ]);
    expect(filed).toHaveLength(1);
    expect(writeTaskCriteria).toHaveBeenCalledTimes(1);
  });
});
