/**
 * task-fit-split.test
 *
 * Building the parts of a purpose split and filing them (#1614): order,
 * cycles, the common criteria, what the follow-ups carry, the declared
 * dependencies, running twice or at once, and a split that fails half-way.
 */
import { describe, it, expect, mock, beforeEach } from 'bun:test';

type Row = Record<string, unknown>;
const ORIGINAL = 7;
let original: Row = {};
let nextId = 100;
const filed: Row[] = [];
let splitApplied: Row | null = null;
const byId = (id: number) => (id === ORIGINAL ? original : filed.find((t) => t.id === id));
const update = mock(async (a: { where: { id: number }; data: Row }) => {
  Object.assign(byId(a.where.id) ?? {}, a.data);
  return {};
});
mock.module('../../../../config', () => ({
  prisma: {
    task: {
      findUnique: async (a: { where: { id: number } }) => byId(a.where.id) ?? null,
      findFirst: async (a: { where: { description: { contains: string } } }) =>
        filed.find((t) => String(t.description).includes(a.where.description.contains)) ?? null,
      update,
    },
    workflowFile: { findFirst: async () => null },
    workflowTransition: { findFirst: async () => splitApplied },
  },
}));
mock.module('../../../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));
const recordTransition = mock(async (p: { cause: string; metadata: Row }) => {
  if (p.cause === 'task_fit_split_applied') splitApplied = { id: 1 };
  return undefined;
});
mock.module('../../transition-recorder', () => ({ recordTransition }));
const writeTaskCriteria = mock(async (_db: unknown, _input: { next: Row }) => ({ ok: true }));
mock.module('../../../task/task-criteria-write', () => ({ writeTaskCriteria }));
let createDelay = 0;
const createTask = mock(async (_db: unknown, input: Row) => {
  if (createDelay) await new Promise((r) => setTimeout(r, createDelay));
  const task = { id: nextId++, ...input };
  filed.push(task);
  return task;
});
mock.module('../../../task/task-mutations', () => ({ createTask }));
const setPrerequisites = mock(async (_id: number, ids: number[]) => ({ ok: true, ids }));
mock.module('../../../task/task-dependencies', () => ({ setPrerequisites }));

const { runTaskFitSplit } = await import('./task-fit-split');
const {
  buildSplitParts,
  assignLeftoverCriteria,
  withCommonCriteria,
  TEST_SCOPE_CRITERION,
  LINE_LIMIT_CRITERION,
} = await import('./task-fit-split-parts');
const { groupPurposes } = await import('./task-fit-measure');

const purpose = (id: string, dependsOn: string[] = []) => ({
  id,
  title: `${id}の目的`,
  scope: `${id}の範囲`,
  files: [`rapitas-backend/services/${id}/x.ts`],
  acceptanceCriteria: [`${id} が通る`],
  dependsOn,
});
const build = (ps: ReturnType<typeof purpose>[], plannedFiles: string[] = []) =>
  buildSplitParts({ plannedFiles, purposes: ps }, groupPurposes(ps));

beforeEach(() => {
  original = {
    id: ORIGINAL,
    description: '元の説明',
    acceptanceCriteria: JSON.stringify(['a が通る', 'b が通る', 'c が通る']),
    themeId: 3,
    priority: 'high',
    projectId: 9,
    constraints: JSON.stringify(['制約']),
    outOfScope: JSON.stringify(['範囲外']),
    workspaceId: 4,
    autoRunExcluded: false,
  };
  nextId = 100;
  filed.length = 0;
  splitApplied = null;
  createDelay = 0;
  for (const m of [update, recordTransition, writeTaskCriteria, createTask, setPrerequisites]) {
    m.mockClear();
  }
});

describe('building the parts', () => {
  it('puts a depended-on purpose first even when declared later', () => {
    const { parts } = build([purpose('a', ['b']), purpose('b')]);
    expect(parts.map((p) => p.purposeIds)).toEqual([['b'], ['a']]);
    expect(parts[1].dependsOn).toEqual([0]);
  });

  it('drops the edge that closes a cycle and keeps every part', () => {
    const { parts, droppedDependencies } = build([purpose('a', ['b']), purpose('b', ['a'])]);
    expect(parts).toHaveLength(2);
    expect(droppedDependencies).toEqual([{ from: 'a', to: 'b' }]);
  });

  it('keeps a dependency outside the cycle (R1)', () => {
    const ps = [purpose('a', ['b']), purpose('b', ['c']), purpose('c', ['b'])];
    const { parts, droppedDependencies } = build(ps);
    expect(droppedDependencies).toEqual([{ from: 'b', to: 'c' }]);
    // b first (a waits on it); a before c by the declared order once b is placed.
    expect(parts.map((p) => p.purposeIds[0])).toEqual(['b', 'a', 'c']);
    expect(parts[1].dependsOn).toEqual([0]);
    expect(parts[2].dependsOn).toEqual([0]);
  });

  it('folds a sixth group into the fifth part', () => {
    const { parts } = build(['a', 'b', 'c', 'd', 'e', 'f'].map((id) => purpose(id)));
    expect(parts).toHaveLength(5);
    expect(parts[4].purposeIds).toEqual(['e', 'f']);
    expect(parts[4].acceptanceCriteria).toEqual(['e が通る', 'f が通る']);
  });

  it('keeps files no purpose names in part 1', () => {
    const { parts } = build([purpose('a'), purpose('b')], ['loose.ts']);
    expect(parts[0].files).toContain('loose.ts');
  });

  it('adds the common criteria once', () => {
    expect(withCommonCriteria(['x'])).toEqual(['x', TEST_SCOPE_CRITERION, LINE_LIMIT_CRITERION]);
    expect(withCommonCriteria(['x', TEST_SCOPE_CRITERION, LINE_LIMIT_CRITERION])).toHaveLength(3);
  });

  // NOTE: A bare "300 lines" criterion made verifiers reject 459-line tests the
  // policy allows (COMPONENT_SPLITTING_POLICY §2-1) and forced replans (1827, 1813, 1808).
  it('states the 500-line allowance for tests in the line-limit criterion', () => {
    expect(LINE_LIMIT_CRITERION).toContain('製品のファイルは300行以内');
    expect(LINE_LIMIT_CRITERION).toContain('テストファイルは500行以内');
  });

  // NOTE: "file a split-only task and make this task depend on it" put the split first. The
  // work had already been done without growing the file, so the order stalled both tasks
  // (1957 for 80 minutes, 1961 behind 1966, 2026-12-16). The split now comes after.
  it('asks a file already over the limit not to grow, and its split to come after', () => {
    expect(LINE_LIMIT_CRITERION).toContain('新しく作る製品のファイルは300行以内');
    expect(LINE_LIMIT_CRITERION).toContain(
      '既に300行を超えている製品のファイルは、このタスクで行数を増やさない',
    );
    expect(LINE_LIMIT_CRITERION).toContain('このタスクの後に別のタスクで行う');
    expect(LINE_LIMIT_CRITERION).not.toContain('このタスクを依存させ');
  });

  // NOTE: Verifiers read "file a split task" as a requirement even when no large file grew,
  // and held 2126 and 2202 (2026-12-22) as unverified for want of a split task.
  it('keeps the split out of the criteria so a missing split task is not a failure', () => {
    expect(LINE_LIMIT_CRITERION).toContain('分割はこのタスクの完了条件に含まない');
    expect(LINE_LIMIT_CRITERION).not.toContain('起票し');
  });

  // NOTE: 1827 was bounced (2026-12-07) because registering its new tests grew
  // ci-gate-tests.txt past 300 lines; a registry must grow by the tests a task adds.
  it('lets the test registries grow by the tests a task adds', () => {
    // Names the registries without "ci-": intake would read that as a CI duty.
    expect(LINE_LIMIT_CRITERION).toContain('rapitas-backend/scripts/ の *-tests.txt');
    expect(LINE_LIMIT_CRITERION).toContain('足したテストの行数ぶんだけ増えてよい');
  });

  it('keeps a criterion no purpose took in part 1', () => {
    const { parts } = build([purpose('a'), purpose('b')]);
    const left = assignLeftoverCriteria(parts, ['a が通る', ' b が 通る', '誰も取らない']);
    expect(left.unassigned).toEqual(['誰も取らない']);
    expect(left.parts[0].acceptanceCriteria).toEqual(['a が通る', '誰も取らない']);
  });
});

describe('filing', () => {
  const parts = () => build([purpose('a'), purpose('b'), purpose('c', ['b'])]).parts;

  it('files follow-ups that carry the task and wait only as declared', async () => {
    const result = await runTaskFitSplit(ORIGINAL, parts());
    expect(result).toMatchObject({ ok: true, followUpTaskIds: [100, 101] });
    expect(filed[0]).toMatchObject({
      title: 'bの目的',
      themeId: 3,
      priority: 'high',
      projectId: 9,
      constraints: ['制約'],
      outOfScope: ['範囲外'],
      workspaceId: 4,
      autoRunExcluded: false,
    });
    const body = String(filed[0].description);
    expect(body.split('\n')[0]).toBe('分割元: #7 / 2');
    expect(body).toContain('## このタスクの範囲');
    expect(body).toContain('## 元のタスク #7 の説明（参考）\n元の説明');
    expect(filed[0].acceptanceCriteria).toEqual([
      'b が通る',
      TEST_SCOPE_CRITERION,
      LINE_LIMIT_CRITERION,
    ]);
    expect(setPrerequisites.mock.calls).toEqual([[101, [100]]]);
    expect(writeTaskCriteria.mock.calls[0][1].next.acceptanceCriteria).toEqual([
      'a が通る',
      TEST_SCOPE_CRITERION,
      LINE_LIMIT_CRITERION,
    ]);
    expect(String(original.description)).toContain('- 分割: このタスクは1部目「aの目的」');
    const applied = recordTransition.mock.calls.find(
      (c) => c[0].cause === 'task_fit_split_applied',
    );
    expect(applied?.[0].metadata).toMatchObject({ stage: 'research', unassignedCriteria: [] });
  });

  // 2324 kept a copied exclusion after its excluded parent 2319 merged; nothing lifted it.
  it('makes follow-ups wait for an excluded task instead of copying its exclusion', async () => {
    original.autoRunExcluded = true;
    await runTaskFitSplit(ORIGINAL, parts());
    expect(filed.map((t) => t.autoRunExcluded)).toEqual([false, false]);
    expect(setPrerequisites.mock.calls).toEqual([
      [101, [100]],
      [100, [ORIGINAL]],
      [101, [100, ORIGINAL]],
    ]);
  });

  it('keeps follow-ups excluded when waiting for the excluded task is refused', async () => {
    original.autoRunExcluded = true;
    setPrerequisites.mockImplementation(async (id: number, ids: number[]) =>
      ids.includes(ORIGINAL) ? ({ ok: false, ids: [] } as never) : { ok: true, ids },
    );
    const result = await runTaskFitSplit(ORIGINAL, parts());
    setPrerequisites.mockImplementation(async (_id: number, ids: number[]) => ({ ok: true, ids }));
    expect(result.ok).toBe(false);
    expect(filed.map((t) => t.autoRunExcluded)).toEqual([true, true]);
  });

  it('files nothing more when run again', async () => {
    await runTaskFitSplit(ORIGINAL, parts());
    expect(await runTaskFitSplit(ORIGINAL, parts())).toMatchObject({
      ok: false,
      skipped: 'already_split',
    });
    expect(createTask).toHaveBeenCalledTimes(2);
  });

  it('files each part once when two runs overlap', async () => {
    createDelay = 5;
    await Promise.all([runTaskFitSplit(ORIGINAL, parts()), runTaskFitSplit(ORIGINAL, parts())]);
    expect(createTask).toHaveBeenCalledTimes(2);
  });

  it('does not split a task a split filed', async () => {
    original.description = '分割元: #3 / 2\n\n本文';
    expect(await runTaskFitSplit(ORIGINAL, parts())).toMatchObject({
      ok: false,
      skipped: 'split_child',
    });
    expect(createTask).not.toHaveBeenCalled();
  });

  it('refuses a marker that belongs to another title', async () => {
    filed.push({ id: 50, title: '別のタスク', description: '分割元: #7 / 2' });
    const result = await runTaskFitSplit(ORIGINAL, parts());
    expect(result.ok).toBe(false);
    expect(result.error).toContain('marker_conflict');
    expect(writeTaskCriteria).not.toHaveBeenCalled();
  });

  it('leaves follow-ups excluded and the criteria whole when a link fails, then resumes', async () => {
    setPrerequisites.mockImplementationOnce(async () => ({ ok: false, ids: [] }) as never);
    const failed = await runTaskFitSplit(ORIGINAL, parts());
    expect(failed).toMatchObject({ ok: false, followUpTaskIds: [100, 101] });
    expect(filed.map((t) => t.autoRunExcluded)).toEqual([true, true]);
    expect(writeTaskCriteria).not.toHaveBeenCalled();
    expect(recordTransition.mock.calls.map((c) => c[0].cause)).toEqual(['task_fit_split_failed']);
    expect(await runTaskFitSplit(ORIGINAL, parts())).toMatchObject({ ok: true });
    expect(createTask).toHaveBeenCalledTimes(2);
    expect(filed.map((t) => t.autoRunExcluded)).toEqual([false, false]);
  });

  it('restores the criteria and the exclusion when a late step fails (R2)', async () => {
    let releases = 0;
    update.mockImplementation(async (a: { where: { id: number }; data: Row }) => {
      if (a.data.autoRunExcluded === false && ++releases === 2) throw new Error('late failure');
      Object.assign(byId(a.where.id) ?? {}, a.data);
      return {};
    });
    const failed = await runTaskFitSplit(ORIGINAL, parts());
    update.mockImplementation(async (a: { where: { id: number }; data: Row }) => {
      Object.assign(byId(a.where.id) ?? {}, a.data);
      return {};
    });
    expect(failed).toMatchObject({ ok: false, error: 'late failure' });
    expect(filed.map((t) => t.autoRunExcluded)).toEqual([true, true]);
    const last = writeTaskCriteria.mock.calls.at(-1)?.[1].next.acceptanceCriteria;
    expect(last).toEqual(['a が通る', 'b が通る', 'c が通る']);
    expect(await runTaskFitSplit(ORIGINAL, parts())).toMatchObject({ ok: true });
    expect(createTask).toHaveBeenCalledTimes(2);
  });

  it('files nothing for fewer than two parts', async () => {
    expect((await runTaskFitSplit(ORIGINAL, parts().slice(0, 1))).ok).toBe(false);
    expect(createTask).not.toHaveBeenCalled();
  });
});
