/**
 * workflow-case-context.files.sqlite.test
 *
 * Solved-case retrieval by planned-file overlap against a real SQLite database
 * (task 2313), including the implementer and planner entry points.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import {
  disposeDatabase,
  raw,
  setAfterOperation,
  takeOperations,
} from './task-iteration-budget.sqlite.test-support';

// Replaces the support module's silent logger so the info line can be asserted.
const infos: Array<{ data: unknown; message: string }> = [];
const logger = {
  info: (data: unknown, message: string) => void infos.push({ data, message }),
  debug() {},
  warn() {},
  error() {},
  fatal() {},
};
mock.module('../../config/logger', () => ({
  logger,
  createLogger: () => logger,
  getBackendLogFilePath: () => 'backend.log',
}));

// Only the prompt parts unrelated to the solved case are stubbed.
mock.module('./workflow-stage-timing', () => ({
  observeWorkflowStage: async (_t: number, _s: string, run: () => unknown) => run(),
}));
mock.module('./workflow-context-snapshot', () => ({
  snapshotSection: async (_t: number, _k: string, build: () => Promise<string>) => build(),
}));
mock.module('./workflow-context-metrics', () => ({ recordContextMetrics: async () => {} }));
mock.module('./workflow-memory-context', () => ({ buildMemoryContext: async () => '' }));
mock.module('./workflow-pitfall-context', () => ({ buildKnownPitfallsSection: async () => '' }));
mock.module('./workflow-hypothesis-context', () => ({ buildHypothesisContext: async () => '' }));
mock.module('./workflow-goal-anchor', () => ({ buildGoalAnchor: async () => '' }));
mock.module('../memory/playbook/playbook-inject', () => ({ buildPlaybookContext: async () => '' }));
mock.module('./learning/repair-risk-tactic-section', () => ({
  buildRepairRiskTacticSection: async () => '',
}));
mock.module('./phase-critic', () => ({
  buildCriticFeedback: async () => '',
  buildCriticLessonsSection: async () => '',
}));
mock.module('../self-improvement/review-viewpoints', () => ({
  withReviewViewpoints: async (_t: number, constraints: string) => constraints,
}));

const { buildCaseContext } = await import('./workflow-case-context');
const { buildImplementerContext } = await import('./workflow-implementer-context');
const { buildPlannerContext } = await import('./workflow-planner-context');
const { bigramJaccard } = await import('../memory/theme-saturation');

// High ids so no legacy on-disk workflow file can collide with a seeded task.
let nextTaskId = 900_000;
let themeNo = 0;

const CURRENT = 'abcdefghijk';
const TITLE_30 = 'abcd';
const UNRELATED = 'mnop';
const CURRENT_FILES = ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts'];
const OVERLAP_40 = ['./src/a.ts', 'src\\b.ts', 'src/e.ts'];
const OVERLAP_50 = ['src/a.ts', 'src/b.ts'];

const research = (files: string[]) =>
  `# research\n\n\`\`\`json task-fit\n${JSON.stringify({ plannedFiles: files })}\n\`\`\`\n`;

const newTheme = async () =>
  (await raw.theme.create({ data: { name: `case-theme-${themeNo++}` } })).id;

async function addFile(taskId: number, fileType: string, content: string) {
  await raw.workflowFile.create({
    data: { taskId, fileType, content, sha256: 'x', sizeBytes: content.length },
  });
}

async function addTask(
  themeId: number,
  opts: {
    title?: string;
    status?: string;
    files?: string[];
    plan?: boolean;
    completedAt?: Date;
    updatedAt?: Date;
  } = {},
): Promise<number> {
  const id = nextTaskId++;
  await raw.task.create({
    data: {
      id,
      themeId,
      title: opts.title ?? UNRELATED,
      status: opts.status ?? 'done',
      completedAt: opts.completedAt ?? new Date('2026-12-01T00:00:00Z'),
      ...(opts.updatedAt ? { updatedAt: opts.updatedAt } : {}),
    },
  });
  if (opts.files) await addFile(id, 'research', research(opts.files));
  if (opts.plan !== false) await addFile(id, 'plan', `# plan of ${id}`);
  return id;
}

const addCurrent = (themeId: number, files: string[] | undefined = CURRENT_FILES) =>
  addTask(themeId, { title: CURRENT, status: 'todo', files, plan: false });

const run = (taskId: number) => buildCaseContext(taskId, { title: CURRENT, description: null });

const batchReads = () =>
  takeOperations().filter((op) => op.model === 'WorkflowFile' && op.operation === 'findMany');

beforeEach(() => {
  setAfterOperation(null);
  takeOperations();
  infos.length = 0;
});

afterAll(async () => {
  setAfterOperation(null);
  await disposeDatabase();
});

describe('buildCaseContext with planned files (real SQLite)', () => {
  test('fixtures have the intended title similarity', () => {
    expect(bigramJaccard(CURRENT, TITLE_30)).toBe(0.3);
    expect(bigramJaccard(CURRENT, UNRELATED)).toBe(0);
  });

  test('scenario 2: injects the case matched by files', async () => {
    const theme = await newTheme();
    const current = await addCurrent(theme);
    const b = await addTask(theme, { files: OVERLAP_40 });
    takeOperations();

    const section = await run(current);

    expect(section).toContain(`#${b}:`);
    expect(section).toContain('類似度 40%');
    expect(batchReads()).toHaveLength(1);
  });

  test('scenario 5: falls back to title without task-fit', async () => {
    const theme = await newTheme();
    const current = await addTask(theme, { title: CURRENT, status: 'todo', plan: false });
    await addFile(current, 'research', '# research\n\nsrc/a.ts in prose only');
    const f = await addTask(theme, { title: TITLE_30, files: OVERLAP_50 });
    takeOperations();

    expect(await run(current)).toContain(`#${f}:`);
    expect(batchReads()).toHaveLength(0);
  });

  test('scenario 7: skips a file match without a plan', async () => {
    const theme = await newTheme();
    const current = await addCurrent(theme);
    const h = await addTask(theme, { files: OVERLAP_50, plan: false });
    const next = await addTask(theme, { files: OVERLAP_40 });

    const section = await run(current);

    expect(section).toContain(`#${next}:`);
    expect(section).not.toContain(`#${h}:`);
  });

  test('scenario 8: ignores a file match of another theme', async () => {
    const theme = await newTheme();
    const current = await addCurrent(theme);
    const i = await addTask(await newTheme(), { files: OVERLAP_50 });

    const section = await run(current);

    expect(section).not.toContain(`#${i}:`);
    expect(section).toBe('');
  });

  test('scenario 9: finds the oldest of 100 completed tasks', async () => {
    const theme = await newTheme();
    const current = await addCurrent(theme);
    const oldest = await addTask(theme, {
      title: TITLE_30,
      completedAt: new Date('2026-01-01T00:00:00Z'),
    });
    for (let n = 0; n < 99; n++) {
      await addTask(theme, { completedAt: new Date(Date.UTC(2026, 5, 1, 0, n)) });
    }

    expect(await run(current)).toContain(`#${oldest}:`);

    const planner = await buildPlannerContext(
      current,
      { title: CURRENT, description: null },
      'ja',
      'standard',
      'TASK_INFO',
      { researchHeader: 'R', instruction: 'I', premortem: 'P', selfContainment: 'S' } as never,
      'QF',
      'STYLE',
    );
    expect(planner).toContain(`#${oldest}:`);
  });

  test('planless implementer context carries the files-matched case', async () => {
    const theme = await newTheme();
    const current = await addCurrent(theme);
    const b = await addTask(theme, { files: OVERLAP_40 });

    const context = await buildImplementerContext(
      current,
      { title: CURRENT, description: null },
      'ja',
      'lightweight',
      'TASK_INFO',
      { leadWithPlan: 'L', leadNoPlan: 'L', constraints: 'C', researchHeader: 'R' } as never,
      'QF',
      'STYLE',
    );

    expect(context).toContain(`#${b}:`);
  });

  test('logs matchedBy for the injected case', async () => {
    const theme = await newTheme();
    const current = await addCurrent(theme);
    const b = await addTask(theme, { files: OVERLAP_40 });

    await run(current);

    const line = infos.find((l) => l.message.includes('Injecting solved-case reference'));
    expect(line?.data).toMatchObject({ cases: [{ id: b, sim: 0.4, matchedBy: 'files' }] });
  });

  test('returns empty and skips the batch read without candidates', async () => {
    const theme = await newTheme();
    const current = await addCurrent(theme);
    takeOperations();

    expect(await run(current)).toBe('');
    expect(batchReads()).toHaveLength(0);
  });

  test('returns empty when the batch read fails', async () => {
    const theme = await newTheme();
    const current = await addCurrent(theme);
    await addTask(theme, { title: TITLE_30, files: OVERLAP_40 });
    setAfterOperation(async (op) => {
      if (op.model === 'WorkflowFile' && op.operation === 'findMany') {
        throw new Error('batch read failed');
      }
    });

    expect(await run(current)).toBe('');
  });
});

type Entry = (taskId: number) => Promise<string>;

const PROBE = { title: CURRENT, description: null };

const ENTRIES: Record<string, Entry> = {
  implementer: (id) =>
    buildImplementerContext(
      id,
      PROBE,
      'ja',
      'lightweight',
      'TASK_INFO',
      { leadWithPlan: 'L', leadNoPlan: 'L', constraints: 'C', researchHeader: 'R' } as never,
      'QF',
      'STYLE',
    ),
  planner: (id) =>
    buildPlannerContext(
      id,
      PROBE,
      'ja',
      'standard',
      'TASK_INFO',
      { researchHeader: 'R', instruction: 'I', premortem: 'P', selfContainment: 'S' } as never,
      'QF',
      'STYLE',
    ),
};

const OVERLAP_60 = ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/e.ts'];
const OLD = new Date('2026-01-01T00:00:00Z');
const newer = (n: number) => new Date(Date.UTC(2026, 5, 1, 0, n));

async function addFillers(theme: number, count: number, opts: Parameters<typeof addTask>[1] = {}) {
  for (let n = 0; n < count; n++) await addTask(theme, { ...opts, completedAt: newer(n) });
}

/** Counterexamples of the entry points: each returns the only task that may be injected. */
const COUNTEREXAMPLES: Array<[string, (theme: number) => Promise<number>]> = [
  [
    'only the oldest of 81 matches by files',
    async (theme) => {
      const oldest = await addTask(theme, { files: OVERLAP_50, completedAt: OLD });
      await addFillers(theme, 80);
      return oldest;
    },
  ],
  [
    'only the oldest of 100 matches by title',
    async (theme) => {
      const oldest = await addTask(theme, { title: TITLE_30, completedAt: OLD });
      await addFillers(theme, 99);
      return oldest;
    },
  ],
  [
    'the 80 newest matches lack a plan and only an older match has one',
    async (theme) => {
      const older = await addTask(theme, { files: OVERLAP_50, completedAt: OLD });
      await addFillers(theme, 80, { files: OVERLAP_50, plan: false });
      return older;
    },
  ],
  [
    'no title matches and only files match',
    async (theme) => {
      await addTask(theme, { files: ['src/z.ts'] });
      return addTask(theme, { files: OVERLAP_50, completedAt: OLD });
    },
  ],
  [
    'only the oldest of 100 has file similarity 0.4',
    async (theme) => {
      const oldest = await addTask(theme, { files: OVERLAP_40, completedAt: OLD });
      await addFillers(theme, 99, { files: ['src/z.ts'] });
      return oldest;
    },
  ],
  [
    'file similarity 0.6 competes with title similarity 0.3',
    async (theme) => {
      await addTask(theme, { title: TITLE_30, completedAt: newer(1) });
      return addTask(theme, { files: OVERLAP_60, completedAt: OLD });
    },
  ],
];

const candidateReads = () =>
  batchReads().filter((op) => {
    const where = (op.args as { where?: { taskId?: { in?: number[] } } }).where;
    return Array.isArray(where?.taskId?.in);
  });

for (const [entryName, entry] of Object.entries(ENTRIES)) {
  describe(`${entryName} entry point: counterexamples`, () => {
    test.each(COUNTEREXAMPLES)('%s', async (_name, seed) => {
      const theme = await newTheme();
      const current = await addCurrent(theme);
      const expected = await seed(theme);
      takeOperations();

      const context = await entry(current);

      expect(context.match(/類似の解決済みタスク #\d+/g)).toEqual([
        `類似の解決済みタスク #${expected}`,
      ]);
      expect(candidateReads()).toHaveLength(1);
    });
  });
}

describe('buildCaseContext candidate data (real SQLite)', () => {
  test.each([
    ['truncated', '```json task-fit\n{"plannedFiles":["src/a.ts","src/b.ts"\n```\n'],
    ['trailing comma', '```json task-fit\n{"plannedFiles":["src/a.ts","src/b.ts",]}\n```\n'],
  ])('ignores %s task-fit JSON but keeps the other candidates', async (_name, broken) => {
    const theme = await newTheme();
    const current = await addCurrent(theme);
    const bad = await addTask(theme, { completedAt: newer(2) });
    await addFile(bad, 'research', broken);
    const good = await addTask(theme, { files: OVERLAP_40 });

    const section = await run(current);

    expect(section).toContain(`#${good}:`);
    expect(section).not.toContain(`#${bad}:`);
  });

  test('judges a candidate with broken task-fit JSON by its title', async () => {
    const theme = await newTheme();
    const current = await addCurrent(theme);
    const bad = await addTask(theme, { title: TITLE_30 });
    await addFile(bad, 'research', '```json task-fit\n{"plannedFiles":\n```\n');

    expect(await run(current)).toContain(`#${bad}:`);
  });

  test('prefers the newer completion on equal score', async () => {
    const theme = await newTheme();
    const current = await addCurrent(theme);
    // Creation order and updatedAt both point the other way.
    const newerDone = await addTask(theme, {
      files: OVERLAP_50,
      completedAt: newer(5),
      updatedAt: OLD,
    });
    const olderDone = await addTask(theme, {
      files: OVERLAP_50,
      completedAt: OLD,
      updatedAt: newer(9),
    });

    const section = await run(current);

    expect(section).toContain(`#${newerDone}:`);
    expect(section).not.toContain(`#${olderDone}:`);
  });

  test('counts files listed only in purposes', async () => {
    const theme = await newTheme();
    const current = await addCurrent(theme);
    const candidate = await addTask(theme);
    const fit = {
      plannedFiles: ['src/a.ts'],
      purposes: [
        {
          id: 'p1',
          title: 't',
          scope: 's',
          files: ['./src/a.ts', 'src/b.ts'],
          acceptanceCriteria: ['c'],
          dependsOn: [],
        },
      ],
    };
    await addFile(candidate, 'research', `\`\`\`json task-fit\n${JSON.stringify(fit)}\n\`\`\`\n`);

    const section = await run(current);

    // Union {a,b} against {a,b,c,d}: 50%, where plannedFiles alone would give 25%.
    expect(section).toContain(`#${candidate}:`);
    expect(section).toContain('類似度 50%');
  });
});
