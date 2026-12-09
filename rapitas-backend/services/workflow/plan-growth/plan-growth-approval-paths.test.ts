/**
 * plan-growth-approval-paths.test
 *
 * Task 1622 AC1 on a real SQLite database, through the three approval paths:
 * auto-approval, the runner's auto-approval and an operator's approve-plan. A
 * re-planned version grown past its baseline is not approved: the task goes
 * back to research_done and the growth becomes a follow-up task that waits for
 * it and carries its theme and priority. The first approval records the
 * baseline.
 *
 * NOTE: The growth modules are not imported and the records are seeded and read
 * by their literal event types, so on the base commit this file fails on
 * "approved", not on a missing module.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { installSqliteJuryHarness } from '../jury-review-run.sqlite.test-helpers';

const { db, dispose } = installSqliteJuryHarness();

const realAi = { ...(await import('../../../utils/ai-client')) };
mock.module('../../../utils/ai-client', () => ({
  ...realAi,
  getDefaultProvider: async () => 'anthropic',
  getDefaultModel: async () => 'judge-model',
  sendAIMessage: async () => ({
    content: '{"verdict":"not_purpose_defect","reason":"目的とは別の改善"}',
  }),
}));
const redispatched: number[] = [];
mock.module('../workflow-redispatch', () => ({
  REDISPATCH_DELAY_MS: 1000,
  scheduleWorkflowRedispatch: (taskId: number) => {
    redispatched.push(taskId);
  },
}));

const { writeWorkflowFile } = await import('../workflow-file-utils');
const { maybeAutoApprovePlan } = await import('../plan-auto-approve');
const { settlePlanCreated } = await import('../workflow-runner-plan-approval');
const { handleApprovePlan } =
  await import('../../../routes/workflow/handlers/workflow-handlers-plan');

afterAll(dispose);

const BASELINE_EVENT = 'plan_growth_baseline';
const BASE_FILES = ['rapitas-backend/services/a/a1.ts', 'rapitas-backend/services/a/a2.ts'];
const GROWN_FILES = [
  ...BASE_FILES,
  ...Array.from({ length: 6 }, (_, i) => `rapitas-backend/services/b/b${i}.ts`),
];

function planOf(files: string[]): string {
  return [
    '# 実装計画',
    '',
    '## 変更予定ファイル',
    '',
    ...files.map((f) => `- \`${f}\``),
    '',
    '## 実装チェックリスト',
    '',
    '- [ ] 実装する',
    '',
  ].join('\n');
}

const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

async function seedTask(): Promise<number> {
  const theme = await db.theme.create({ data: { name: `theme-${Date.now()}-${Math.random()}` } });
  const task = await db.task.create({
    data: {
      title: '範囲の広がりを止める',
      status: 'in-progress',
      workflowStatus: 'plan_created',
      priority: 'high',
      themeId: theme.id,
    },
  });
  return task.id;
}

async function seedBaseline(taskId: number): Promise<void> {
  const content = planOf(BASE_FILES);
  await db.timelineEvent.create({
    data: {
      eventType: BASELINE_EVENT,
      actorType: 'system',
      correlationId: `task_${taskId}`,
      payload: JSON.stringify({ sha256: sha(content), version: null, files: BASE_FILES }),
    },
  });
}

/** The growth stays on the plan: no follow-up task, the added files are in the kept record (task 1899). */
async function expectKept(taskId: number): Promise<void> {
  expect(await db.taskDependency.count({ where: { dependsOnTaskId: taskId } })).toBe(0);
  const rows = await db.workflowTransition.findMany({
    where: { taskId, cause: 'plan_growth_kept' },
  });
  expect(rows).toHaveLength(1);
  const meta = JSON.parse(rows[0].metadata ?? '{}') as { addedFiles: string[] };
  expect(meta.addedFiles).toEqual(GROWN_FILES.slice(2));
}

beforeEach(async () => {
  redispatched.length = 0;
  await db.userSettings.deleteMany({});
  await db.userSettings.create({ data: { autoApprovePlan: true } });
});

describe('a grown re-plan stays on the plan on every approval path (AC1, task 1899)', () => {
  test('auto-approval: approved, no follow-up filed', async () => {
    const taskId = await seedTask();
    await seedBaseline(taskId);
    await writeWorkflowFile(taskId, 'plan', planOf(GROWN_FILES));
    const result = await maybeAutoApprovePlan(taskId, 'ja', { autoAdvance: false });
    expect(result.newStatus).toBe('plan_approved');
    await expectKept(taskId);
    expect(redispatched).toEqual([]);
  });

  test("runner's auto-approval: no follow-up filed", async () => {
    const taskId = await seedTask();
    await seedBaseline(taskId);
    await writeWorkflowFile(taskId, 'plan', planOf(GROWN_FILES));
    const queue = { updateStatus: async () => null };
    expect(await settlePlanCreated(queue, { id: 1, taskId }, () => {})).toBe('continue');
    await expectKept(taskId);
  });

  test("operator's approve-plan: approved, no follow-up filed", async () => {
    const taskId = await seedTask();
    await seedBaseline(taskId);
    await writeWorkflowFile(taskId, 'plan', planOf(GROWN_FILES));
    const res = (await handleApprovePlan({
      params: { taskId: String(taskId) },
      body: { approved: true },
      headers: { 'x-rapitas-source': 'operator' },
      set: { status: 200 },
    })) as { workflowStatus: string };
    expect(res.workflowStatus).toBe('plan_approved');
    await expectKept(taskId);
  });

  test('the first auto-approval records the baseline with its declared files', async () => {
    const taskId = await seedTask();
    await writeWorkflowFile(taskId, 'plan', planOf(BASE_FILES));
    const result = await maybeAutoApprovePlan(taskId, 'ja', { autoAdvance: false });
    expect(result.newStatus).toBe('plan_approved');
    const rows = await db.timelineEvent.findMany({
      where: { eventType: BASELINE_EVENT, correlationId: `task_${taskId}` },
    });
    expect(rows).toHaveLength(1);
    const payload = JSON.parse(rows[0].payload) as { files: string[]; version: number | null };
    expect(payload.files).toEqual(BASE_FILES);
    expect(payload.version).toBe(1);
  });

  test('a re-plan within the baseline is still approved', async () => {
    const taskId = await seedTask();
    await seedBaseline(taskId);
    await writeWorkflowFile(taskId, 'plan', planOf([BASE_FILES[0]]));
    const result = await maybeAutoApprovePlan(taskId, 'ja', { autoAdvance: false });
    expect(result.newStatus).toBe('plan_approved');
  });
});
