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
