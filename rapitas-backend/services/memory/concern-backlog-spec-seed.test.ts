/**
 * concern-backlog-spec-seed.test
 *
 * Proves the production entrance: convertConcernToTask hands the concern's
 * location to the spec seeding, so the failing test's path reaches createTask,
 * and makes a review finding's task wait for the earlier task on the same file.
 */
import { describe, it, expect, mock, beforeEach } from 'bun:test';

type Row = Record<string, unknown>;
type Edge = { taskId: number; dependsOnTaskId: number };

// In-memory tables: the generated SQLite client is not available when this CI gate runs.
let concerns: Row[] = [];
let tasks: { id: number; title: string; status: string }[] = [];
let edges: Edge[] = [];
let nextTaskId = 100;

const findConcern = ({ where }: { where: { id: number } }) =>
  Promise.resolve(concerns.find((c) => c.id === where.id) ?? null);
const mockFindFirst = mock(findConcern);
const listEarlier = ({ where }: { where: { taskId: number; sourceId: { startsWith: string } } }) =>
  Promise.resolve(
    concerns.filter(
      (c) => c.taskId === where.taskId && String(c.sourceId).startsWith(where.sourceId.startsWith),
    ),
  );
const mockFindMany = mock(listEarlier);
const saveEdges = ({ data }: { data: Edge[] }) => {
  edges.push(...data);
  return Promise.resolve({});
};
const mockCreateMany = mock(saveEdges);
const mockWarn = mock((..._args: unknown[]) => {});
const addTask = (_p: unknown, input: Row) => {
  const task = { id: nextTaskId++, title: String(input.title), status: 'todo' };
  tasks.push(task);
  return Promise.resolve(task);
};
const mockCreateTask = mock(addTask);

const db = {
  knowledgeEntry: {
    findFirst: mockFindFirst,
    findMany: mockFindMany,
    update: mock(({ where, data }: { where: { id: number }; data: Row }) => {
      Object.assign(concerns.find((c) => c.id === where.id) ?? {}, data);
      return Promise.resolve({});
    }),
  },
  theme: {
    findFirst: mock(() => Promise.resolve(null)),
    findMany: mock(() => Promise.resolve([])),
  },
  task: {
    findUnique: mock(() => Promise.resolve(null)),
    findMany: mock(({ where }: { where: { id: { in: number[] }; status?: { notIn: string[] } } }) =>
      Promise.resolve(
        tasks.filter((t) => where.id.in.includes(t.id) && !where.status?.notIn.includes(t.status)),
      ),
    ),
    update: mock(() => Promise.resolve({})),
  },
  taskDependency: {
    findMany: mock(({ where }: { where?: { taskId: number } }) =>
      Promise.resolve(
        edges
          .filter((e) => !where || e.taskId === where.taskId)
          .map((e) => ({ ...e, dependsOn: tasks.find((t) => t.id === e.dependsOnTaskId) })),
      ),
    ),
    deleteMany: mock(({ where }: { where: { taskId: number } }) => {
      edges = edges.filter((e) => e.taskId !== where.taskId);
      return Promise.resolve({});
    }),
    createMany: mockCreateMany,
  },
  gitHubIssue: { findMany: mock(() => Promise.resolve([])) },
  $transaction: <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => fn(db),
};

mock.module('../../config/database', () => ({
  ensureDatabaseConnection: () => Promise.resolve(),
  prisma: db,
}));
mock.module('../../config/logger', () => ({
  createLogger: () => ({ info() {}, debug() {}, warn: mockWarn, error() {} }),
  getBackendLogFilePath: () => '',
  logger: { info() {}, debug() {}, warn: mockWarn, error() {}, child: () => ({}) },
}));
mock.module('../task/task-mutations', () => ({ createTask: mockCreateTask }));
mock.module('./concern-relevance-check', () => ({
  checkConcernStillRelevant: mock(() => Promise.resolve(null)),
}));
// The promoter's own gates and bookkeeping are not under test; its call into the conversion is.
mock.module('../workflow/auto-run/concern-promotion-guard', () => ({
  retireIfRejected: () => Promise.resolve(false),
}));
mock.module('../workflow/auto-run/concern-location-staleness', () => ({
  retireConcernIfLocationGone: () => Promise.resolve(false),
}));
mock.module('../workflow/auto-run/backlog-promoter-idea', () => ({
  markAutoCreated: () => Promise.resolve(),
  recordFiling: () => Promise.resolve(),
  promoteIdea: () => Promise.resolve(false),
}));

import { missingRequiredSpec } from '../task/task-spec-requirements';
import { checkSpecQuality } from '../intake/spec-quality-checker';

const { convertConcernToTask } = await import('./concern-backlog-service');
// Dynamic for the same reason: a static import would bind the real database.
const { listPrerequisites } = await import('../task/task-dependencies');
const { orderAfterSameReviewTask } = await import('./concern-review-order');
const { toConcernEntry } = await import('./concern-backlog-queries');
const { concernBacklogRoutes } = await import('../../routes/memory/concern-backlog');
const { promoteConcern } = await import('../workflow/auto-run/backlog-promoter-execute');

beforeEach(() => {
  concerns = [];
  tasks = [];
  edges = [];
  nextTaskId = 100;
  mockFindFirst.mockReset().mockImplementation(findConcern);
  mockFindMany.mockReset().mockImplementation(listEarlier);
  mockCreateMany.mockReset().mockImplementation(saveEdges);
  mockCreateTask.mockReset().mockImplementation(addTask);
  mockWarn.mockReset();
});

describe('convertConcernToTask', () => {
  it('convertConcernToTask seeds the failing test path into acceptanceCriteria', async () => {
    mockFindFirst.mockResolvedValue({
      id: 1,
      title: '既存テスト失敗: foo/bar.test.ts',
      content: 'fails',
      category: 'bug',
      tags: '["severity:high","source:verification-triage","loc:foo/bar.test.ts:42"]',
      sourceId: 'open',
      themeId: 5,
      taskId: null,
      createdAt: new Date(),
    });

    await convertConcernToTask(1);

    const input = mockCreateTask.mock.calls[0][1];
    expect(JSON.stringify(input.acceptanceCriteria)).toContain('`foo/bar.test.ts` が通る');
    // The weakening ban reaches createTask too, one assertion per banned way.
    const constraints = JSON.stringify(input.constraints);
    for (const word of ['skip', '除外', '期待値の削除', '上限時間の延長だけ']) {
      expect(constraints).toContain(word);
    }
    // The verifier judges the criteria, so the ban must arrive there as well.
    const bans = (input.acceptanceCriteria as string[]).filter((c) =>
      c.includes('テストを弱めて通さない'),
    );
    expect(bans).toHaveLength(1);
    for (const word of ['skip', '除外', '期待値の削除', '上限時間の延長だけ']) {
      expect(bans[0]).toContain(word);
    }
    // The intake judges, fed what createTask was actually given.
    const stored = {
      goals: JSON.stringify(input.goals),
      constraints: JSON.stringify(input.constraints),
      acceptanceCriteria: JSON.stringify(input.acceptanceCriteria),
    };
    expect(missingRequiredSpec({ ...stored, userAcceptanceChecks: null })).toEqual([]);
    expect(checkSpecQuality({ description: null, ...stored }).isAdequate).toBe(true);
  });
});

const REVIEW = 'adversarial_review_out_of_criteria';
const FOLLOW_UP = 'adversarial_review_follow_up';
const FULL_PATH = 'rapitas-backend/services/github-issues/issue-task-sync.ts: const LIMIT';
const BARE_NAME = 'issue-task-sync.ts の GH_LIST_LIMIT';

/** Stores an open concern and returns its id. */
function addConcern(
  id: number,
  { source = REVIEW, location = FULL_PATH as string | null, origin = 1927 as number | null } = {},
): number {
  const tags = ['severity:high', `source:${source}`];
  if (location !== null) tags.push(`loc:${location}`);
  concerns.push({
    id,
    title: `finding ${id}`,
    content: 'detail',
    category: 'bug',
    tags: JSON.stringify(tags),
    sourceId: 'open',
    themeId: 5,
    taskId: origin,
    createdAt: new Date(),
  });
  return id;
}

function resetTables(): void {
  concerns = [];
  tasks = [];
  edges = [];
  nextTaskId = 100;
}

async function convert(id: number): Promise<number> {
  const taskId = await convertConcernToTask(id);
  if (taskId === null) throw new Error('conversion failed');
  return taskId;
}

const prerequisiteIds = async (taskId: number) =>
  (await listPrerequisites(taskId)).map((p) => p.id);

/** Converts an earlier concern, then a later one; returns what the later task waits for. */
async function convertPair(
  later: Parameters<typeof addConcern>[1] = {},
  earlier: Parameters<typeof addConcern>[1] = {},
): Promise<number[]> {
  await convert(addConcern(1, { location: BARE_NAME, ...earlier }));
  return prerequisiteIds(await convert(addConcern(2, later)));
}

describe('convertConcernToTask ordering of review findings', () => {
  it('場面1: 同じ発見元・同じファイル名なら先のタスクに依存する', async () => {
    expect(await convertPair()).toEqual([100]);
  });

  it('follow-up の出所どうし・2出所をまたぐ組でも依存する', async () => {
    expect(await convertPair({ source: FOLLOW_UP }, { source: FOLLOW_UP })).toEqual([100]);
    resetTables();
    expect(await convertPair({ source: FOLLOW_UP })).toEqual([100]);
  });

  it('場面2: 終了した先行には依存しない', async () => {
    for (const status of ['done', 'completed', 'failed', 'cancelled', 'archived']) {
      resetTables();
      const earlier = await convert(addConcern(1));
      tasks.find((t) => t.id === earlier)!.status = status;
      expect(await prerequisiteIds(await convert(addConcern(2)))).toEqual([]);
    }
  });

  it('場面3: ファイル名が違えば依存しない', async () => {
    expect(await convertPair({ location: 'services/other.ts' })).toEqual([]);
  });

  it('場面4: 発見元が違えば依存しない', async () => {
    expect(await convertPair({ origin: 1928 })).toEqual([]);
  });

  it('場面5: 対象箇所が無い、またはファイル名が無ければ依存しない', async () => {
    expect(await convertPair({ location: null })).toEqual([]);
    const later = await convert(addConcern(3, { location: '取得の上限' }));
    expect(await prerequisiteIds(later)).toEqual([]);
  });

  it('場面6: 発見元が無ければ依存しない', async () => {
    expect(await convertPair({ origin: null }, { origin: null })).toEqual([]);
  });

  it('場面7: 同じ出所の未完了が2件なら id の大きい方だけに依存する', async () => {
    const first = await convert(addConcern(1));
    const second = await convert(addConcern(2));
    const third = await convert(addConcern(3));
    expect(await prerequisiteIds(second)).toEqual([first]);
    expect(await prerequisiteIds(third)).toEqual([second]);
  });

  it('id が大きい候補には依存しない', async () => {
    tasks.push({ id: 500, title: 'later', status: 'todo' });
    addConcern(1);
    concerns[0].sourceId = 'task_500';
    expect(await prerequisiteIds(await convert(addConcern(2)))).toEqual([]);
  });

  it('場面8: 依存の登録が失敗してもタスクは作られ、警告が残る', async () => {
    const failures = [
      () => mockCreateMany.mockImplementation(() => Promise.reject(new Error('write failed'))),
      // A stored reverse link makes setPrerequisites refuse with ok: false (cycle).
      () => edges.push({ taskId: 100, dependsOnTaskId: 101 }),
      () => mockFindMany.mockImplementation(() => Promise.reject(new Error('read failed'))),
    ];
    for (const fail of failures) {
      resetTables();
      mockCreateMany.mockImplementation(saveEdges);
      mockFindMany.mockImplementation(listEarlier);
      mockWarn.mockReset();
      await convert(addConcern(1));
      addConcern(2);
      fail();
      expect(await convertConcernToTask(2)).toBe(101);
      expect(concerns[1].sourceId).toBe('task_101');
      expect(edges.filter((e) => e.taskId === 101)).toEqual([]);
      expect(mockWarn).toHaveBeenCalled();
    }
  });

  it('新しい懸念が verification-triage なら依存しない', async () => {
    expect(await convertPair({ source: 'verification-triage' })).toEqual([]);
  });

  it('先の懸念だけが verification-triage なら依存しない', async () => {
    expect(await convertPair({}, { source: 'verification-triage' })).toEqual([]);
  });
});

describe('orderAfterSameReviewTask as the entrance of the file-name match', () => {
  it('場面1: 同じ発見元・同じファイル名なら先のタスクに依存する', async () => {
    // The two locations differ as text; only the extracted file name is the same.
    await convert(addConcern(1, { location: BARE_NAME }));
    addConcern(2, { location: FULL_PATH });
    tasks.push({ id: 101, title: 'later', status: 'todo' });

    await orderAfterSameReviewTask(toConcernEntry(concerns[1] as never), 101);

    expect(await prerequisiteIds(101)).toEqual([100]);
  });
});

describe('production entrances of the conversion', () => {
  it('POST /concerns/:id/convert-to-task で後のタスクが先のタスクに依存する', async () => {
    await convert(addConcern(1));
    addConcern(2);
    const res = await concernBacklogRoutes.handle(
      new Request('http://localhost/concerns/2/convert-to-task', { method: 'POST' }),
    );
    expect(await res.json()).toEqual({ success: true, taskId: 101 });
    expect(await prerequisiteIds(101)).toEqual([100]);
  });

  it('自動昇格 (promoteConcern) で後のタスクが先のタスクに依存する', async () => {
    await convert(addConcern(1));
    addConcern(2);
    expect(await promoteConcern(5, { id: 2, severity: 'high' })).toBe(true);
    expect(await prerequisiteIds(101)).toEqual([100]);
  });
});
