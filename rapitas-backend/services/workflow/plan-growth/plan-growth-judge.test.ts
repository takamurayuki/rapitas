/**
 * plan-growth-judge.test
 *
 * The growth thresholds T1–T4 at their boundaries (task 1622 AC1, AC2), and
 * AC6: saves through writeWorkflowFile record the four measures per version,
 * and recordPlanBaseline (plan-baseline.ts) keeps the approved version's
 * number and declared files.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { installSqliteJuryHarness } from '../jury-review-run.sqlite.test-helpers';

const { db, dispose } = installSqliteJuryHarness();
const { judgePlanGrowth } = await import('./plan-growth-judge');
const { recordPlanBaseline, readGrowthState, planSha } = await import('./plan-baseline');
const { writeWorkflowFile } = await import('../workflow-file-utils');

afterAll(dispose);

const files = (prefix: string, n: number) =>
  Array.from({ length: n }, (_, i) => `${prefix}${i}.ts`);

function judge(over: {
  baseline: string[];
  current: string[];
  allowed?: string[];
  versions?: string[];
}) {
  return judgePlanGrowth({
    baselineFiles: over.baseline,
    allowedFiles: over.allowed ?? [],
    currentFiles: over.current,
    versionShasAfterBaseline: over.versions ?? [],
    baselineSha: 'base',
  });
}

describe('judgePlanGrowth thresholds', () => {
  const base20 = files('b', 20);
  const cases: {
    name: string;
    baseline: string[];
    current: string[];
    grown: boolean;
    reason?: string;
  }[] = [
    {
      name: 'T1: 5 added to 20 (25%) stays',
      baseline: base20,
      current: [...base20, ...files('n', 5)],
      grown: false,
    },
    {
      name: 'T1: 6 added to 20 (30%) grows',
      baseline: base20,
      current: [...base20, ...files('n', 6)],
      grown: true,
      reason: 'T1',
    },
    {
      name: 'T2: 3 added to 10 (exactly 30%) stays',
      baseline: files('b', 10),
      current: [...files('b', 10), ...files('n', 3)],
      grown: false,
    },
    {
      name: 'T2: 4 added to 10 (40%) grows',
      baseline: files('b', 10),
      current: [...files('b', 10), ...files('n', 4)],
      grown: true,
      reason: 'T2',
    },
    {
      name: 'T2: 1 added to 3 (33%) grows',
      baseline: files('b', 3),
      current: [...files('b', 3), 'n.ts'],
      grown: true,
      reason: 'T2',
    },
    {
      name: 'no added file never grows',
      baseline: base20,
      current: base20.slice(0, 5),
      grown: false,
    },
    {
      name: 'swapping files counts the new ones',
      baseline: files('b', 10),
      current: [...files('b', 6), ...files('n', 4)],
      grown: true,
      reason: 'T2',
    },
  ];
  for (const c of cases) {
    test(c.name, () => {
      const v = judge(c);
      expect(v.grown).toBe(c.grown);
      if (c.reason) expect(v.reasons).toContain(c.reason as 'T1');
    });
  }

  test('T3: 25 declared files with 1 added to 24 stays, 26 grows', () => {
    const base = files('b', 24);
    expect(judge({ baseline: base, current: [...base, 'n.ts'] }).reasons).not.toContain('T3');
    const base25 = files('b', 25);
    const v = judge({ baseline: base25, current: [...base25, 'n.ts'] });
    expect(v.reasons).toContain('T3');
  });

  test('T3: 26 files whose additions are all allowed do not grow', () => {
    const base = files('b', 20);
    const allowed = files('a', 6);
    const v = judge({ baseline: base, current: [...base, ...allowed], allowed });
    expect(v).toMatchObject({ grown: false, added: [] });
  });

  test('T4: 3 distinct revisions stay, 4 grow when a file was added', () => {
    const base = files('b', 20);
    const current = [...base, 'n.ts'];
    expect(judge({ baseline: base, current, versions: ['v1', 'v2', 'v3'] }).grown).toBe(false);
    const v = judge({ baseline: base, current, versions: ['v1', 'v2', 'v3', 'v4'] });
    expect(v.reasons).toEqual(['T4']);
    expect(v.distinctRevisions).toBe(4);
  });

  test('T4: duplicates and the baseline content are not counted', () => {
    const base = files('b', 20);
    const v = judge({
      baseline: base,
      current: [...base, 'n.ts'],
      versions: ['v1', 'v1', 'base', 'v2', 'v3', 'v3'],
    });
    expect(v.distinctRevisions).toBe(3);
    expect(v.grown).toBe(false);
  });

  test('T4: many revisions without an added file do not grow', () => {
    const base = files('b', 20);
    expect(
      judge({ baseline: base, current: base, versions: ['1', '2', '3', '4', '5'] }).grown,
    ).toBe(false);
  });

  test('an empty baseline grows on any added file', () => {
    expect(judge({ baseline: [], current: ['n.ts'] }).grown).toBe(true);
    expect(judge({ baseline: [], current: [] }).grown).toBe(false);
  });
});

const plan = (fs: string[], checks: number) =>
  [
    '# 実装計画',
    '',
    '変更行数の見積もり: 約80行',
    '',
    '## 変更予定ファイル',
    '',
    ...fs.map((f) => `- \`${f}\``),
    '',
    '## 実装チェックリスト',
    '',
    ...Array.from({ length: checks }, (_, i) => `- [ ] 項目${i}`),
    '',
  ].join('\n');

describe('AC6: per-version measures and the baseline record', () => {
  test('two saves record two versions; the baseline keeps the approved version and its files', async () => {
    const task = await db.task.create({
      data: { title: 't', status: 'in-progress', workflowStatus: 'plan_created' },
    });
    const v1 = plan(['rapitas-backend/services/a/x.ts', 'rapitas-backend/services/b/y.ts'], 2);
    const v2 = plan(['rapitas-backend/services/a/x.ts'], 1);
    await writeWorkflowFile(task.id, 'plan', v1);
    await writeWorkflowFile(task.id, 'plan', v2);
    const rows = await db.timelineEvent.findMany({
      where: { eventType: 'plan_version_metrics', correlationId: `task_${task.id}` },
      orderBy: { id: 'asc' },
    });
    expect(rows.map((r) => JSON.parse(r.payload))).toMatchObject([
      {
        version: 1,
        declaredFileCount: 2,
        checklistItemCount: 2,
        subsystemCount: 2,
        estimatedChangedLines: 80,
      },
      { version: 2, declaredFileCount: 1, checklistItemCount: 1, subsystemCount: 1 },
    ]);

    expect(await recordPlanBaseline(task.id, v2, 'auto')).toBe(true);
    // Only the first approval becomes the baseline.
    expect(await recordPlanBaseline(task.id, v1, 'ui')).toBe(false);
    const state = await readGrowthState(task.id);
    expect(state.baseline).toMatchObject({
      sha256: planSha(v2),
      version: 2,
      files: ['rapitas-backend/services/a/x.ts'],
      declaredFileCount: 1,
      checklistItemCount: 1,
      groupCount: 1,
      approvedBy: 'auto',
    });
    // A version saved after the baseline is counted as a revision.
    await writeWorkflowFile(task.id, 'plan', v1);
    expect((await readGrowthState(task.id)).versionShasAfterBaseline).toEqual([planSha(v1)]);
  });

  test('a baseline whose content was never saved records version null', async () => {
    const task = await db.task.create({ data: { title: 't', status: 'todo' } });
    await recordPlanBaseline(task.id, plan(['a.ts'], 1), 'operator');
    expect((await readGrowthState(task.id)).baseline?.version).toBeNull();
  });
});
