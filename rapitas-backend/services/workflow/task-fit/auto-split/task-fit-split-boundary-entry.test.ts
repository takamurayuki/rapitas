/**
 * task-fit-split-boundary-entry.test
 *
 * Through the production entries of a split (runTaskFitSplit for E1-E3,
 * writeSplitInTransaction for E4), the parent's boundary table reaches the
 * child's description and criteria (#1936).
 */
import { describe, it, expect, mock, beforeEach } from 'bun:test';

type Row = Record<string, unknown>;
const ORIGINAL = 7;
let original: Row = {};
let nextId = 100;
const filed: Row[] = [];
let splitApplied: Row | null = null;
const metadata: Row[] = [];
const byId = (id: number) => (id === ORIGINAL ? original : filed.find((t) => t.id === id));
const taskApi = {
  findUnique: async (a: { where: { id: number } }) => byId(a.where.id) ?? null,
  findUniqueOrThrow: async (a: { where: { id: number } }) => byId(a.where.id),
  findFirst: async (a: { where: { description: { contains: string } } }) =>
    filed.find((t) => String(t.description).includes(a.where.description.contains)) ?? null,
  update: async (a: { where: { id: number }; data: Row }) => {
    Object.assign(byId(a.where.id) ?? {}, a.data);
    return {};
  },
};
const db = {
  task: taskApi,
  workflowFile: { findFirst: async () => null },
  workflowTransition: {
    findFirst: async () => splitApplied,
    create: async (a: { data: { metadata: string } }) => {
      metadata.push(JSON.parse(a.data.metadata));
      return {};
    },
  },
};
mock.module('../../../../config', () => ({ prisma: db }));
mock.module('../../../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));
mock.module('../../transition-recorder', () => ({
  recordTransition: async (p: { cause: string; metadata: Row }) => {
    if (p.cause === 'task_fit_split_applied') splitApplied = { id: 1 };
    metadata.push(p.metadata);
  },
}));
const kept: string[][] = [];
mock.module('../../../task/task-criteria-write', () => ({
  writeTaskCriteria: async (_db: unknown, i: { next: { acceptanceCriteria: string[] } }) => {
    kept.push(i.next.acceptanceCriteria);
    return { ok: true };
  },
}));
const fileChild = async (_db: unknown, input: Row) => {
  const task = { id: nextId++, ...input };
  filed.push(task);
  return task;
};
mock.module('../../../task/task-mutations', () => ({ createTask: fileChild }));
mock.module('../../../task/task-create-helpers', () => ({ insertParentTask: fileChild }));
mock.module('../../../task/task-dependencies', () => ({
  setPrerequisites: async () => ({ ok: true }),
  setPrerequisitesInTransaction: async () => ({ ok: true }),
}));

const { runTaskFitSplit } = await import('./task-fit-split');
const { writeSplitInTransaction, fileFollowUps } = await import('./task-fit-split-writes');
const { toSplitParts, buildSplitParts } = await import('./task-fit-split-parts');
const { groupPurposes } = await import('./task-fit-measure');
const { BOUNDARY_TABLE_CRITERION } = await import('./inherit');

const TABLE = [
  '## 境界の表',
  '| 場合 | 結果 |',
  '| --- | --- |',
  '| A行 | a結果 |',
  '| B行 | b結果 |',
  '| C行 | c結果 |',
].join('\n');
const part = (id: string, boundaryRows?: number[], dependsOn: number[] = []) => ({
  title: `${id}の目的`,
  scope: `${id}の範囲`,
  files: [`rapitas-backend/services/${id}/x.ts`],
  purposeIds: [id],
  acceptanceCriteria: [`${id} が通る`],
  dependsOn,
  ...(boundaryRows ? { boundaryRows } : {}),
});

beforeEach(() => {
  original = {
    id: ORIGINAL,
    description: `元の説明\n\n${TABLE}\n`,
    acceptanceCriteria: JSON.stringify(['a が通る', 'b が通る']),
    themeId: 3,
    autoRunExcluded: false,
  };
  nextId = 100;
  filed.length = 0;
  metadata.length = 0;
  kept.length = 0;
  splitApplied = null;
});

describe('entries E1-E3: runTaskFitSplit', () => {
  it('entry E1/E2/E3: runTaskFitSplit copies parent table rows into child', async () => {
    const result = await runTaskFitSplit(ORIGINAL, [part('a'), part('b', [1, 3], [0])]);
    expect(result.ok).toBe(true);
    const body = String(filed[0].description);
    expect(body).toContain('## 境界の表（元のタスク #7 から引き継ぎ）');
    expect(body).toContain('| A行 | a結果 |');
    expect(body).toContain('| C行 | c結果 |');
    expect(body.indexOf('| C行 | c結果 |')).toBeLessThan(body.indexOf('## 元のタスク #7'));
    expect(
      (filed[0].acceptanceCriteria as string[]).filter((c) => c === BOUNDARY_TABLE_CRITERION),
    ).toHaveLength(1);
    // The parent keeps its own table untouched.
    expect(String(original.description)).toContain(TABLE);
  });

  it('boundary table row 2: a stored part without rows copies every row (older question)', async () => {
    const [, old] = toSplitParts([part('a'), { ...part('b', undefined, [0]) }]);
    await runTaskFitSplit(ORIGINAL, [part('a'), old]);
    const section = String(filed[0].description).split('## 元のタスク')[0];
    for (const k of ['A行', 'B行', 'C行']) expect(section).toContain(k);
  });

  it('toSplitParts keeps boundaryRows of a stored part', () => {
    expect(toSplitParts([part('a', [2])])[0].boundaryRows).toEqual([2]);
  });

  it('boundary table row 3: a parent without a table files the same child as before', async () => {
    original.description = '元の説明';
    await runTaskFitSplit(ORIGINAL, [part('a'), part('b', [1], [0])]);
    expect(String(filed[0].description)).not.toContain('境界の表');
    expect(String(filed[0].acceptanceCriteria)).not.toContain(BOUNDARY_TABLE_CRITERION);
  });

  it('boundary table row 4: dropped numbers are recorded and the rest is copied', async () => {
    await runTaskFitSplit(ORIGINAL, [part('a'), part('b', [2, 9], [0])]);
    const section = String(filed[0].description).split('## 元のタスク')[0];
    expect(section).toContain('B行');
    expect(section).not.toContain('A行');
    const applied = metadata.find((m) => 'droppedBoundaryRows' in m);
    expect(applied?.droppedBoundaryRows).toEqual([{ part: 2, rows: [9] }]);
  });
});

describe('entry E4: writeSplitInTransaction', () => {
  it('entry E4: writeSplitInTransaction copies parent table rows', async () => {
    const tx = db as unknown as Parameters<typeof writeSplitInTransaction>[0];
    await writeSplitInTransaction(tx, ORIGINAL, [part('a'), part('b', [3], [0])], {});
    const body = String(filed[0].description);
    expect(body).toContain('| C行 | c結果 |');
    expect(body.split('## 元のタスク')[0]).not.toContain('A行');
    expect(filed[0].acceptanceCriteria).toContain(BOUNDARY_TABLE_CRITERION);
    expect(metadata.some((m) => 'droppedBoundaryRows' in m)).toBe(true);
  });
});

describe('entry fileFollowUps', () => {
  it('childDescription includes the inherited boundary section', async () => {
    const followUps: number[] = [];
    await fileFollowUps(
      db as unknown as Parameters<typeof fileFollowUps>[0],
      ORIGINAL,
      [part('a'), part('b', [2], [0])],
      followUps,
      [],
      (input) => fileChild(null, input as unknown as Row) as Promise<{ id: number }>,
    );
    const body = String(filed[0].description);
    expect(followUps).toEqual([filed[0].id as number]);
    expect(body).toContain('## 境界の表（元のタスク #7 から引き継ぎ）');
    expect(body.split('## 元のタスク')[0]).toContain('| B行 | b結果 |');
    expect(body.split('## 元のタスク')[0]).not.toContain('A行');
    expect(filed[0].acceptanceCriteria).toContain(BOUNDARY_TABLE_CRITERION);
  });
});

describe('criteria of the boundary rows', () => {
  const marked = (c: unknown) =>
    (c as string[]).filter((x) => x === BOUNDARY_TABLE_CRITERION).length;

  it('boundary table row 2: missing spec copies all rows and adds the criterion once', async () => {
    await runTaskFitSplit(ORIGINAL, [part('a'), part('b', [], [0])]);
    expect(marked(filed[0].acceptanceCriteria)).toBe(1);
    expect(String(filed[0].description)).toContain('C行');
  });

  it('boundary table row 4: dropped numbers still add the criterion once', async () => {
    await runTaskFitSplit(ORIGINAL, [part('a'), part('b', [2, 9], [0])]);
    expect(marked(filed[0].acceptanceCriteria)).toBe(1);
  });

  it('boundary table row 5: the parent keeps its own criteria and table', async () => {
    await runTaskFitSplit(ORIGINAL, [part('a'), part('b', [1], [0])]);
    expect(kept).toHaveLength(1);
    expect(kept[0]).toContain('a が通る');
    expect(kept[0]).not.toContain('b が通る');
    expect(marked(kept[0])).toBe(0);
    expect(String(original.description)).toContain(TABLE);
  });
});

describe('purposes merged into one part', () => {
  const purpose = (
    id: string,
    file: string,
    boundaryRows?: number[],
    dependsOn: string[] = [],
  ) => ({
    id,
    title: `${id}の目的`,
    scope: `${id}の範囲`,
    files: [file],
    acceptanceCriteria: [`${id} が通る`],
    dependsOn,
    ...(boundaryRows ? { boundaryRows } : {}),
  });
  const filedRows = async (specs: Array<number[] | undefined>) => {
    const ps = [
      purpose('a', 'rapitas-backend/services/a/x.ts'),
      purpose('b', 'rapitas-backend/services/shared/x.ts', specs[0], ['a']),
      purpose('c', 'rapitas-backend/services/shared/x.ts', specs[1], ['a']),
    ];
    const { parts } = buildSplitParts({ plannedFiles: [], purposes: ps }, groupPurposes(ps));
    expect(parts).toHaveLength(2);
    await runTaskFitSplit(ORIGINAL, parts);
    return String(filed[0].description).split('## 元のタスク')[0];
  };

  it.each([
    ['[99] and [1]', [[99], [1]]],
    ['[0] and [2]', [[0], [2]]],
    [
      '[-1,99] and [1,3]',
      [
        [-1, 99],
        [1, 3],
      ],
    ],
    ['one purpose without a spec', [undefined, [1]]],
  ])('a merged part with %s copies every row', async (_name, specs) => {
    const section = await filedRows(specs as Array<number[] | undefined>);
    for (const k of ['A行', 'B行', 'C行']) expect(section).toContain(k);
  });

  it('merged valid specs copy only the united rows', async () => {
    const section = await filedRows([[1], [3]]);
    expect(section).toContain('A行');
    expect(section).toContain('C行');
    expect(section).not.toContain('B行');
  });
});
