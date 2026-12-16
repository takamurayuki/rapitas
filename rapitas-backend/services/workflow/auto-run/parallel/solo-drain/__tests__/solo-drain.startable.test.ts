/**
 * solo-drain.startable.test
 *
 * Task 1809 case table: a task that cannot start alone is never waited for —
 * no `solo_wait_started`, no held-back work — and an open wait ends recording
 * which condition blocked it. The targets are passed to the pick directly, so
 * the table cannot pass merely because a blocked task is not a candidate.
 */
import { beforeEach, describe, expect, test } from 'bun:test';
import { pickSelectableCandidate } from '../../../auto-run-selection-pick';
import type { ScopeOverlapContext, SelectionResult } from '../../../auto-run-selection-types';
import { buildParallelFilter } from '../../parallel-filter';
import { buildParkResult, type ParkMark } from '../../parked-mark';
import {
  ANY_FILE,
  MIN,
  OTHER_FILE,
  RUNNING_FILE,
  T0,
  planOf,
  seedWait,
  soloDb,
  task,
  waitRows,
  type FakeItem,
  type FakeTask,
  type SoloDb,
  type SoloDbOptions,
} from './solo-drain.test-support';

// The env overrides would replace the limits the fake settings give.
beforeEach(() => {
  delete process.env.AUTO_RUN_GLOBAL_MAX_CONCURRENCY;
  delete process.env.AUTO_RUN_THEME_MAX_CONCURRENCY;
});

const anyTask = (over: Partial<FakeTask> = {}) =>
  task(20, { priority: 'low', plan: planOf(ANY_FILE), ...over });
const other = () => task(21, { priority: 'high', plan: planOf(OTHER_FILE) });
const running = () => task(7, { status: 'in-progress', plan: planOf(RUNNING_FILE) });
/** Unfinished task of an unrelated theme, for the dependency rows. */
const prerequisite = () => task(99, { themeId: 9 });

interface Case {
  target?: Partial<FakeTask>;
  db?: Partial<SoloDbOptions>;
  scope?: { files: string[]; strict: boolean };
}

const world = (c: Case = {}) =>
  soloDb({
    tasks: [running(), anyTask(c.target), other(), prerequisite()],
    heads: { 1: 7 },
    ...c.db,
  });

const scopeOf = (c: Case): ScopeOverlapContext | undefined =>
  c.scope && {
    openPrFiles: c.scope.files,
    strict: c.scope.strict,
    getPlanFiles: async (id: number) => (id === 20 ? [ANY_FILE] : [OTHER_FILE]),
  };

const mark = (kind: ParkMark['kind'], over: Partial<ParkMark> = {}): FakeItem => ({
  id: 200,
  taskId: 20,
  themeId: 1,
  status: 'queued',
  priority: 50,
  result: buildParkResult({
    kind,
    peerTaskIds: kind === 'recheck' ? [7] : [],
    peerPrNumbers: kind === 'overlap' ? [99] : [],
    files: [],
    since: new Date(T0).toISOString(),
    until: null,
    reason: 'waiting',
    ...over,
  }),
});

/** One selection of theme 1 over `[other, target]`, whatever state the target is in. */
async function pick(db: SoloDb, c: Case, atMs: number): Promise<SelectionResult> {
  const now = () => new Date(T0 + atMs);
  const eligible = [21, 20].flatMap((id) => db.tasks.filter((t) => t.id === id));
  const opponents = db.runs.flatMap((r) =>
    r.currentTaskId == null ? [] : [{ taskId: r.currentTaskId, sameTheme: r.themeId === 1 }],
  );
  const parallelFilter = opponents.length
    ? buildParallelFilter(db.client, opponents, null, {
        readPlan: async (id) => db.tasks.find((t) => t.id === id)?.plan ?? null,
      })
    : undefined;
  return pickSelectableCandidate(db.client, 1, eligible, {
    parallelFilter,
    scopeOverlap: scopeOf(c),
    parked: { now },
    now,
  });
}

const picked = (result: SelectionResult) => (result.found ? result.taskId : null);
const reasons = (result: SelectionResult) => (result.rejected ?? []).map((r) => r.reason);

const endedMetadata = (db: SoloDb) =>
  db.transitions
    .filter((t) => t.taskId === 20 && t.cause === 'solo_wait_ended')
    .map((t) => JSON.parse(t.metadata) as Record<string, unknown>);

const BLOCKED: Array<[string, Case, string, unknown]> = [
  [
    'an open PR overlap without a CI wait',
    { scope: { files: [ANY_FILE], strict: false } },
    'open_pr_overlap',
    { files: [ANY_FILE] },
  ],
  [
    'an open PR overlap during a CI wait',
    { scope: { files: [ANY_FILE], strict: true } },
    'open_pr_overlap',
    { files: [ANY_FILE] },
  ],
  [
    'an unfinished prerequisite in the table',
    { target: { unmetDependency: true } },
    'dependency_table',
    { taskIds: [99] },
  ],
  [
    'an unfinished prerequisite in the text',
    { target: { description: 'タスク 99 の完了後に実施' } },
    'dependency_text',
    { taskIds: [99] },
  ],
  [
    'an unfinished prerequisite named in the plan it follows',
    {
      target: {
        workflowStatus: 'plan_approved',
        plan: `${planOf(ANY_FILE)}\n20 を 99 に依存させる`,
      },
    },
    'dependency_text',
    { taskIds: [99] },
  ],
  [
    'an overlap parked mark',
    { db: { items: [mark('overlap')], openPrs: [99] } },
    'parked',
    { parkKind: 'overlap' },
  ],
  [
    'an operator parked mark',
    { db: { items: [mark('operator', { until: new Date(T0 + 600 * MIN).toISOString() })] } },
    'parked',
    { parkKind: 'operator' },
  ],
  ['a halt reason', { target: { haltReason: 'budget' } }, 'halted', undefined],
  [
    'a plan awaiting approval',
    { target: { workflowStatus: 'plan_created' } },
    'plan_approval',
    undefined,
  ],
  [
    'a question awaiting an answer',
    { target: { workflowStatus: 'awaiting_question' } },
    'awaiting_answer',
    undefined,
  ],
  [
    'an exclusion from auto-run',
    { target: { autoRunExcluded: true } },
    'auto_run_excluded',
    undefined,
  ],
  ['a stopped theme', { db: { themeStatus: { 1: 'idle' } } }, 'theme_stopped', undefined],
  ['a disabled workflow', { target: { workflowDisabled: true } }, 'workflow_disabled', undefined],
  ['a blocked status', { target: { status: 'blocked' } }, 'task_status', { status: 'blocked' }],
];

describe.each(BLOCKED)('a target with %s', (_name, c, condition, detail) => {
  test('is not waited for, so the other task is chosen', async () => {
    const db = world(c);
    expect(picked(await pick(db, c, 0))).toBe(21);
    expect(waitRows(db, 20)).toEqual([]);
  });

  test('ends an open wait with the condition, holds nothing back and stays out', async () => {
    const db = world(c);
    seedWait(db, 20);
    const result = await pick(db, c, 31 * MIN);
    expect(picked(result)).toBe(21);
    expect(reasons(result)).not.toContain('solo_wait_drain');
    expect(waitRows(db, 20)).toEqual(['started', 'ended:unstartable']);
    expect(endedMetadata(db)[0]).toMatchObject({ themeId: 1, condition });
    expect(endedMetadata(db)[0]!.detail).toEqual(detail);

    expect(picked(await pick(db, c, 32 * MIN))).toBe(21);
    expect(waitRows(db, 20)).toEqual(['started', 'ended:unstartable']);
  });
});

describe('a startable target is still waited for', () => {
  const CONTROLS: Array<[string, Case]> = [
    ['nothing blocking', {}],
    ['an open PR that does not overlap', { scope: { files: ['docs/readme.txt'], strict: false } }],
    ['a re-check mark', { db: { items: [mark('recheck')] } }],
    [
      // The plan it follows names 99, but 99 waits for it in the table: a cycle, not a prerequisite.
      'a named task that already waits for it',
      {
        target: {
          workflowStatus: 'plan_approved',
          plan: `${planOf(ANY_FILE)}\n20 を 99 に依存させると循環する`,
        },
        db: { waits: [{ taskId: 99, dependsOnTaskId: 20 }] },
      },
    ],
    [
      // Task 1957 (2026-12-16): the plan was sent back, and its sentence kept the task out for 80 minutes.
      'a prerequisite named only in a plan sent back for rewriting',
      {
        target: {
          workflowStatus: 'research_done',
          plan: `${planOf(ANY_FILE)}\n20 を 99 に依存させる`,
        },
      },
    ],
  ];

  test.each(CONTROLS)('with %s: the wait starts, then holds new work', async (_name, c) => {
    const db = world(c);
    expect(picked(await pick(db, c, 0))).toBe(21);
    expect(waitRows(db, 20)).toEqual(['started']);
    expect(reasons(await pick(db, c, 30 * MIN))).toContain('solo_wait_drain');
    expect(waitRows(db, 20)).toEqual(['started']);
  });

  test('once nothing runs the target is chosen alone', async () => {
    const c: Case = {
      db: { heads: {} },
      scope: { files: ['docs/readme.txt'], strict: false },
    };
    const db = world(c);
    seedWait(db, 20);
    expect(picked(await pick(db, c, 31 * MIN))).toBe(20);
  });

  test('an in-progress target keeps its wait although its plan overlaps an open PR', async () => {
    const c: Case = {
      target: { status: 'in-progress' },
      scope: { files: [ANY_FILE], strict: false },
    };
    const db = world(c);
    seedWait(db, 20);
    expect(reasons(await pick(db, c, 31 * MIN))).toContain('solo_wait_drain');
    expect(waitRows(db, 20)).toEqual(['started']);
  });

  test('a doubled ended row leaves no open wait behind', async () => {
    const db = world();
    seedWait(db, 20);
    for (const atMs of [MIN, MIN]) {
      db.addTransition({ taskId: 20, cause: 'solo_wait_ended', createdAt: new Date(T0 + atMs) });
    }
    expect(picked(await pick(db, {}, 31 * MIN))).toBe(21);
  });
});

test('the recorded overlap files are capped at 20', async () => {
  const files = Array.from({ length: 25 }, (_, i) => `services/many/f${i}.ts`);
  const db = world();
  seedWait(db, 20);
  await pickSelectableCandidate(db.client, 1, [other()], {
    scopeOverlap: { openPrFiles: files, strict: false, getPlanFiles: async () => files },
    now: () => new Date(T0 + 31 * MIN),
  });
  const detail = endedMetadata(db)[0]!.detail as { files: string[] };
  expect(detail.files).toEqual(files.slice(0, 20));
});

test('a failed prerequisite read leaves the selection and the wait as they were', async () => {
  const db = world();
  seedWait(db, 20);
  db.prisma.task.findUnique = async () => {
    throw new Error('db down');
  };
  expect(picked(await pick(db, {}, 31 * MIN))).toBe(21);
  expect(waitRows(db, 20)).toEqual(['started']);
});
