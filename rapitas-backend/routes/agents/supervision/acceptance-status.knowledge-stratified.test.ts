/**
 * acceptance-status stratified knowledge comparison tests
 *
 * Fires the backlog scheduler's knowledge_reuse job and the supervision
 * heartbeat scheduler's snapshot cycle, then checks that the workflow-mode
 * stratified difference reaches GET /agents/supervision/acceptance-status.
 */
import { beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  createPrismaFake,
  createTimelineFake,
} from '../../../services/supervision/testing/timeline-fake';

process.env.RAPITAS_DATA_DIR = mkdtempSync(join(tmpdir(), 'knowledge-stratified-'));

// The scheduled job reads the real clock, so the seeds are anchored to it too.
const NOW = new Date();
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000);

const fake = createTimelineFake(NOW);
const db = createPrismaFake();
let failModeRead = false;

const task = db.prisma.task as {
  findMany: (args?: { select?: Record<string, boolean> }) => Promise<unknown[]>;
};
type ScheduleRow = { kind: string; enabled: boolean; lastRunAt: Date | null };
const schedules: ScheduleRow[] = [];
const prisma = {
  ...db.prisma,
  backlogSchedule: {
    findMany: async () => schedules.map((r) => ({ ...r })),
    createMany: async ({ data }: { data: ScheduleRow[] }) => {
      schedules.push(...data.map((r) => ({ ...r, lastRunAt: null })));
    },
    updateMany: async (args: { where: { kind: string }; data: Partial<ScheduleRow> }) => {
      for (const r of schedules) if (r.kind === args.where.kind) Object.assign(r, args.data);
    },
  },
  task: {
    ...task,
    findMany: async (args?: { select?: Record<string, boolean> }) => {
      if (failModeRead && args?.select?.workflowMode) throw new Error('mode read down');
      return task.findMany(args);
    },
  },
  timelineEvent: {
    findMany: async (args: { where: { eventType: string; createdAt: { gte: Date } } }) =>
      fake.rows
        .filter((r) => r.eventType === args.where.eventType)
        .filter((r) => r.createdAt >= args.where.createdAt.gte)
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
        .map((r) => ({ payload: r.payload })),
  },
};

mock.module('../../../services/memory/timeline', () => fake.module);
mock.module('../../../config/database', () => ({ prisma }));
// Spread the real module: the backlog scheduler's jobs import its other exports.
const concernService = await import('../../../services/memory/concern-backlog-service');
mock.module('../../../services/memory/concern-backlog-service', () => ({
  ...concernService,
  listConcerns: async () => ({ concerns: [], total: 0 }),
}));

const { handleGetAcceptanceStatus } = await import('./supervision-handlers');
const { refreshAcceptanceSnapshot } = await import('../../../services/supervision');
const { evaluateAndRecordKnowledgeReuse } =
  await import('../../../services/supervision/knowledge-reuse-evaluator');
const { readLatestKnowledgeReuseEval, recordKnowledgeReuseEval } =
  await import('../../../services/supervision/knowledge-reuse-comparison');
const { startBacklogScheduler, stopBacklogScheduler } =
  await import('../../../services/scheduling/backlog-scheduler');
const { ensureSchedulesSeeded } =
  await import('../../../services/scheduling/backlog-schedule-service');
const { startSupervisionHeartbeatScheduler, stopSupervisionHeartbeatScheduler } =
  await import('../../../services/supervision');

/** Seeds `total` tasks of one mode and group, the first `successes` of them bounce-free. */
function seedGroup(mode: string, withCase: boolean, successes: number, total: number): void {
  for (let i = 0; i < total; i += 1) {
    const id = db.state.tasks.length + 1;
    const row = { id, parentId: null, acceptanceCriteria: '["a"]', workflowMode: mode };
    db.state.tasks.push(row);
    const causes = i < successes ? ['auto_merged'] : ['auto_merged', 'verify_repair'];
    for (const cause of causes) {
      db.state.transitions.push({
        taskId: id,
        toStatus: 'completed',
        cause,
        createdAt: hoursAgo(4),
      });
    }
    fake.seed({
      eventType: 'context_section_metrics',
      payload: {
        taskId: id,
        role: 'planner',
        sections: withCase ? [{ name: 'case', chars: 100 }] : [],
      },
      createdAt: hoursAgo(10),
    });
  }
}

function seedScenario1(): void {
  seedGroup('lightweight', true, 6, 10);
  seedGroup('lightweight', false, 3, 10);
  seedGroup('standard', true, 5, 10);
  seedGroup('standard', false, 5, 10);
}

const eventsOf = (eventType: string) => fake.rows.filter((r) => r.eventType === eventType);

/** Scheduler callbacks are fire-and-forget, so their effect is polled for. */
async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !done(); i += 1) await Bun.sleep(5);
  expect(done()).toBe(true);
}

/** Starts a scheduler and hands back the timer callback it registered. */
function captureTimer(start: () => void): () => void {
  const timers: Array<() => void> = [];
  const spy = spyOn(globalThis, 'setInterval').mockImplementation(((fn: () => void) => {
    timers.push(fn);
    return 0;
  }) as unknown as typeof setInterval);
  try {
    start();
  } finally {
    spy.mockRestore();
  }
  return timers[0];
}

/** One poll of the backlog scheduler in which only knowledge_reuse is due. */
async function runScheduledKnowledgeReuse(): Promise<void> {
  await ensureSchedulesSeeded();
  for (const r of schedules) {
    r.enabled = r.kind === 'knowledge_reuse';
    // Two days overdue: due at any hour of the day.
    r.lastRunAt = new Date(NOW.getTime() - 3 * 24 * 3_600_000);
  }
  const poll = captureTimer(startBacklogScheduler);
  try {
    poll();
    await until(() => eventsOf('supervision_knowledge_reuse_eval').length === 1);
  } finally {
    stopBacklogScheduler();
  }
}

async function getStatus() {
  return (await handleGetAcceptanceStatus({ query: {}, body: undefined, set: {} })) as {
    denominators: Record<string, unknown>;
  };
}

async function refreshAndGet() {
  await refreshAcceptanceSnapshot({ heartbeatIntervalMs: 60_000, now: NOW });
  return getStatus();
}

beforeEach(() => {
  fake.rows.length = 0;
  db.state.transitions.length = 0;
  db.state.tasks.length = 0;
  db.state.pullRequests.length = 0;
  schedules.length = 0;
  failModeRead = false;
});

describe('GET /agents/supervision/acceptance-status stratified knowledge comparison', () => {
  test('GET returns the stratified difference and the strata used', async () => {
    seedScenario1();

    await runScheduledKnowledgeReuse();
    const beat = captureTimer(() => startSupervisionHeartbeatScheduler(60_000));
    try {
      await until(() => eventsOf('supervision_acceptance_snapshot').length === 1);
      const first = await getStatus();
      expect(first.denominators.knowledgeStratifiedEffectSize).toBe(0.15);
      expect(first.denominators.knowledgeStrataUsed).toBe(2);

      // The snapshot is due again on every fifth timer cycle, not only at start.
      for (let cycle = 1; cycle <= 5; cycle += 1) {
        beat();
        await until(() => eventsOf('supervision_monitor_heartbeat').length === cycle + 1);
      }
      await until(() => eventsOf('supervision_acceptance_snapshot').length === 2);
    } finally {
      stopSupervisionHeartbeatScheduler();
    }
  });

  test('GET returns null for a record written before the stratified fields', async () => {
    fake.seed({
      eventType: 'supervision_knowledge_reuse_eval',
      correlationId: 'supervision_acceptance',
      payload: {
        schemaVersion: 1,
        evalSetVersion: 'bounce-free-vs-planner-case-v1',
        methodVersion: 'two-proportion-wald-ci-v1',
        pairedN: 40,
        effectSize: 0.15,
      },
      createdAt: hoursAgo(1),
    });

    const body = await refreshAndGet();

    expect(body.denominators.knowledgeEffectSize).toBe(0.15);
    expect(body.denominators.knowledgeStratifiedEffectSize).toBeNull();
    expect(body.denominators.knowledgeStrataUsed).toBeNull();

    const { latest } = await readLatestKnowledgeReuseEval();
    expect(latest?.stratifiedEffectSize).toBeNull();
    expect(latest?.strataUsed).toBeNull();

    // strataUsed 0 (no usable stratum) must survive the round trip, unlike "not computed".
    await recordKnowledgeReuseEval({ ...latest!, stratifiedEffectSize: null, strataUsed: 0 });
    expect((await readLatestKnowledgeReuseEval()).latest?.strataUsed).toBe(0);
  });

  test('records nothing when the workflow-mode read fails', async () => {
    seedScenario1();
    failModeRead = true;

    expect(await evaluateAndRecordKnowledgeReuse({ now: NOW })).toBe(0);
    expect(fake.rows.some((r) => r.eventType === 'supervision_knowledge_reuse_eval')).toBe(false);
  });
});
