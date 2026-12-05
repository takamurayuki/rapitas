/**
 * split-intake.test
 *
 * Filing the parts of a split and running intake on the follow-ups (#1661),
 * with input shaped like the split of task 1607: the criteria of one part must
 * not reach another through the parent description the follow-up embeds.
 * Imports existing modules only, so it runs against the code before the fix.
 */
import { describe, it, expect, mock, beforeEach } from 'bun:test';

type Row = Record<string, unknown>;
const ORIGINAL = 7;
const tasks = new Map<number, Row>();
let nextId = 100;
let splitApplied: Row | null = null;
const ruleRecords: { taskId: number; metadata: Row }[] = [];

const column = (v: unknown) => (Array.isArray(v) ? JSON.stringify(v) : (v ?? null));
const prisma = {
  task: {
    findUnique: async (a: { where: { id: number } }) => {
      const row = tasks.get(a.where.id);
      return row ? { ...row } : null;
    },
    findFirst: async (a: { where: { description: { contains: string } } }) =>
      [...tasks.values()].find((t) =>
        String(t.description).includes(a.where.description.contains),
      ) ?? null,
    findMany: async () => [],
    update: async (a: { where: { id: number }; data: Row }) => {
      Object.assign(tasks.get(a.where.id) ?? {}, a.data);
      return {};
    },
    updateMany: async () => ({ count: 1 }),
  },
  workflowTransition: {
    findFirst: async (a: { where: { cause?: string } }) =>
      a.where.cause === 'task_fit_split_applied' ? splitApplied : null,
  },
  workflowFile: { findFirst: async () => null },
};
mock.module('../../../../../config', () => ({
  prisma,
  // named-tests pulls in modules that take their logger from config
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));
mock.module('../../../../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));
mock.module('../../../transition-recorder', () => ({
  recordTransition: async (p: { taskId: number; cause: string; metadata: Row }) => {
    if (p.cause === 'task_fit_split_applied') splitApplied = { id: 1 };
    if (p.cause === 'criteria_auto_fixed') ruleRecords.push(p);
  },
}));
mock.module('../../../workflow-file-utils', () => ({
  resolveWorkflowDir: async () => ({ dir: '/wf' }),
  readWorkflowFile: async () => null,
  writeWorkflowFile: async () => '/wf/question.md',
}));
mock.module('../../../../task/task-criteria-write', () => ({
  writeTaskCriteria: async (_db: unknown, input: { taskId: number; next: Row }) => {
    const row = tasks.get(input.taskId)!;
    for (const [key, value] of Object.entries(input.next)) row[key] = column(value);
    return { ok: true };
  },
}));
mock.module('../../../../task/task-mutations', () => ({
  createTask: async (_db: unknown, input: Row) => {
    const id = nextId++;
    const row: Row = {
      id,
      title: input.title,
      description: input.description,
      goals: column(input.goals),
      constraints: column(input.constraints),
      acceptanceCriteria: column(input.acceptanceCriteria),
      workflowStatus: 'draft',
      theme: { isDevelopment: true },
      parent: null,
    };
    tasks.set(id, row);
    return { ...row };
  },
}));
mock.module('../../../../task/task-dependencies', () => ({
  setPrerequisites: async () => ({ ok: true }),
}));

// What the description-derivation returns: the second part's criteria, which is
// what the parent text embedded in every follow-up led it to on task 1653.
const PART2 = [
  '食い違いは、同じ組を二重に保存しないことをテストで示す',
  '既存の否定行を片付ける手順を用意する',
];
const deriveTaskSpec = mock(async () => ({
  spec: { goals: ['導出ゴール'], constraints: [], acceptanceCriteria: PART2 },
  source: 'ai',
}));
mock.module('../../../../task/task-spec-deriver', () => ({
  deriveTaskSpec,
  generateIntakeQuestions: async () => [],
}));
mock.module('../../../../communication/notification-service', () => ({
  createNotification: async () => ({ id: 1 }),
  notifyIntakeQuestionPending: async () => ({ id: 1 }),
}));

const { runTaskFitSplit } = await import('../task-fit-split');
const { buildSplitParts, TEST_SCOPE_CRITERION, LINE_LIMIT_CRITERION } =
  await import('../task-fit-split-parts');
const { groupPurposes } = await import('../task-fit-measure');
const { ensureIntakeReady } = await import('../../../../intake/intake-gate');
const { UNCHANGED_ROUTE_CRITERION } = await import('../../../../intake/criteria-autofix');

const PART1 = ['統合元は想起から除外されることをテストで示す'];
const PART3 = ['知識の質を日次の一覧で読めることをテストで示す'];
const LOOSE = 'どの目的にも割り当てていない条件も残る';
const COMMON = [TEST_SCOPE_CRITERION, LINE_LIMIT_CRITERION];

const purpose = (id: string, title: string, acceptanceCriteria: string[]) => ({
  id,
  title,
  scope: `${title}を直す`,
  files: [`rapitas-backend/services/${id}/x.ts`],
  acceptanceCriteria,
  dependsOn: [],
});
const purposes = [
  purpose('p1', '想起の絞り込み', PART1),
  purpose('p2', '食い違いの検知を絞る', PART2),
  purpose('p3', '知識の質を日次の一覧で読めるようにする', PART3),
];
const parts = () => buildSplitParts({ plannedFiles: [], purposes }, groupPurposes(purposes)).parts;
const criteria = (id: number) => JSON.parse(String(tasks.get(id)!.acceptanceCriteria)) as string[];

beforeEach(() => {
  tasks.clear();
  nextId = 100;
  splitApplied = null;
  ruleRecords.length = 0;
  deriveTaskSpec.mockClear();
  tasks.set(ORIGINAL, {
    id: ORIGINAL,
    title: '知識の質を上げる',
    description: [
      '知識の想起と検知と日次レポートをまとめて直す。',
      '',
      '## 決定事項',
      '- 食い違いは同じ組を二重に保存しない',
    ].join('\n'),
    acceptanceCriteria: JSON.stringify([...PART1, ...PART2, ...PART3, LOOSE]),
    goals: JSON.stringify(['知識の質を上げる']),
    constraints: JSON.stringify(['保護パスは変更しない']),
    themeId: 1,
    priority: 'medium',
    projectId: 1,
    workspaceId: 1,
    autoRunExcluded: false,
    workflowStatus: 'research_done',
    theme: { isDevelopment: true },
    parent: null,
  });
});

describe('a split followed by intake', () => {
  it('各部の条件は担当範囲・共通条件・no_unchanged_route の追加と完全一致する', async () => {
    const result = await runTaskFitSplit(ORIGINAL, parts());
    expect(result).toMatchObject({ ok: true, followUpTaskIds: [100, 101] });
    const expected = [
      [ORIGINAL, [...PART1, LOOSE, ...COMMON]],
      [100, [...PART2, ...COMMON]],
      [101, [...PART3, ...COMMON]],
    ] as const;
    for (const [id, initial] of expected) expect(criteria(id)).toEqual(initial);
    for (const [id] of expected) {
      expect((await ensureIntakeReady(id)).status).toBe('ready');
    }
    for (const [id, initial] of expected) {
      expect(criteria(id)).toEqual([...initial, UNCHANGED_ROUTE_CRITERION]);
    }
    expect(
      ruleRecords.map(({ taskId, metadata }) => ({ taskId, changes: metadata.changes })),
    ).toEqual(
      expected.map(([taskId]) => ({
        taskId,
        changes: [{ rule: 'no_unchanged_route', before: null, after: UNCHANGED_ROUTE_CRITERION }],
      })),
    );
    expect(deriveTaskSpec).not.toHaveBeenCalled();
    for (const id of result.followUpTaskIds) {
      expect(tasks.get(id)!.description).toContain(
        '## 決定事項\n- 食い違いは同じ組を二重に保存しない',
      );
      expect(JSON.parse(String(tasks.get(id)!.constraints))).toEqual(['保護パスは変更しない']);
    }
    // 再取り込みでも条件と規則の記録を重複させない。
    for (const [id, initial] of expected) {
      expect((await ensureIntakeReady(id)).status).toBe('ready');
      expect(criteria(id)).toEqual([...initial, UNCHANGED_ROUTE_CRITERION]);
    }
    expect(ruleRecords).toHaveLength(3);
    expect(deriveTaskSpec).not.toHaveBeenCalled();
  });

  it('files the part scope as the goal, so nothing is derived from the description', async () => {
    await runTaskFitSplit(ORIGINAL, parts());
    await ensureIntakeReady(100);
    await ensureIntakeReady(101);
    expect(JSON.parse(String(tasks.get(101)!.goals))).toEqual([
      '知識の質を日次の一覧で読めるようにするを直す',
    ]);
    expect(deriveTaskSpec).not.toHaveBeenCalled();
  });

  it('規則非該当の後続は各部の条件と共通条件だけを保持する', async () => {
    tasks.get(ORIGINAL)!.description = '知識の想起と検知と一覧をまとめて直す。';
    await runTaskFitSplit(ORIGINAL, parts());
    for (const [id, own] of [
      [100, PART2],
      [101, PART3],
    ] as const) {
      expect((await ensureIntakeReady(id)).status).toBe('ready');
      expect(criteria(id)).toEqual([...own, ...COMMON]);
    }
    expect(ruleRecords).toEqual([]);
    expect(deriveTaskSpec).not.toHaveBeenCalled();
  });
});
