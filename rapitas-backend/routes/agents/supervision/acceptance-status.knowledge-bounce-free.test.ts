/**
 * acceptance-status knowledge comparison tests
 *
 * Runs the evaluator, the snapshot refresh and GET /agents/supervision/
 * acceptance-status in order, and checks that the knowledge comparison counts a
 * bounce-free completion as success.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  createPrismaFake,
  createTimelineFake,
} from '../../../services/supervision/testing/timeline-fake';

process.env.RAPITAS_DATA_DIR = mkdtempSync(join(tmpdir(), 'knowledge-bounce-free-'));

const NOW = new Date(Date.now() + 5 * 24 * 3_600_000);
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000);

const fake = createTimelineFake(NOW);
const db = createPrismaFake();
let failBounceRead = false;
let bounceReads = 0;

const workflowTransition = db.prisma.workflowTransition as {
  findMany: (args?: { where?: Record<string, unknown> }) => Promise<unknown[]>;
};
const prisma = {
  ...db.prisma,
  workflowTransition: {
    findMany: async (args?: { where?: Record<string, unknown> }) => {
      // Only the evaluator's completion/bounce read filters on both keys at the top level.
      if (args?.where?.taskId && args.where.cause) {
        bounceReads += 1;
        if (failBounceRead) throw new Error('transition read down');
      }
      return workflowTransition.findMany(args);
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
mock.module('../../../services/memory/concern-backlog-service', () => ({
  listConcerns: async () => ({ concerns: [], total: 0 }),
}));

const { handleGetAcceptanceStatus } = await import('./supervision-handlers');
const { refreshAcceptanceSnapshot } = await import('../../../services/supervision');
const { evaluateAndRecordKnowledgeReuse } =
  await import('../../../services/supervision/knowledge-reuse-evaluator');

type Row = [cause: string, toStatus?: string, at?: Date];

/** Seeds one task with its transitions and the planner context that sets its group. */
function seedTask(withKnowledge: boolean, rows: Row[]): number {
  const id = db.state.tasks.length + 1;
  db.state.tasks.push({ id, parentId: null, acceptanceCriteria: '["a"]' });
  for (const [cause, toStatus = 'completed', at = hoursAgo(4)] of rows) {
    db.state.transitions.push({ taskId: id, toStatus, cause, createdAt: at });
  }
  fake.seed({
    eventType: 'context_section_metrics',
    payload: {
      taskId: id,
      role: 'planner',
      sections: withKnowledge ? [{ name: 'case', chars: 100 }] : [],
    },
    createdAt: hoursAgo(10),
  });
  return id;
}

const bounce = (cause: string, at: Date = hoursAgo(5)): Row => [cause, 'in_progress', at];

async function evaluateAndGet() {
  expect(await evaluateAndRecordKnowledgeReuse({ now: NOW })).toBe(1);
  await refreshAcceptanceSnapshot({ heartbeatIntervalMs: 60_000, now: NOW });
  return (await handleGetAcceptanceStatus({ query: {}, body: undefined, set: {} })) as {
    evalSetVersion: string;
    denominators: Record<string, unknown>;
  };
}

beforeEach(() => {
  fake.rows.length = 0;
  db.state.transitions.length = 0;
  db.state.tasks.length = 0;
  db.state.pullRequests.length = 0;
  failBounceRead = false;
  bounceReads = 0;
});

describe('GET /agents/supervision/acceptance-status knowledge comparison', () => {
  test('GET returns bounce-free success rates for both groups', async () => {
    seedTask(true, [['auto_merged']]);
    seedTask(true, [['verify_no_change_confirmed']]);
    seedTask(true, [['pr_ci_completed'], bounce('verify_repair')]);
    seedTask(false, [['auto_merge_recovered']]);
    seedTask(false, [['auto_merged'], bounce('ci_repair')]);
    seedTask(false, [['pr_ci_completed'], bounce('blocked_escalated')]);

    const body = await evaluateAndGet();

    expect(body.denominators.knowledgeSuccessRateWithKB).toBe(0.667);
    expect(body.denominators.knowledgeSuccessRateWithoutKB).toBe(0.333);
    expect(body.evalSetVersion).toBe('bounce-free-vs-planner-case-v1');
  });

  test('failed and pending tasks stay in the denominator as non-successes', async () => {
    seedTask(true, [['auto_merged']]);
    seedTask(true, [['phase_failed:implementer', 'blocked']]);
    const pending = seedTask(true, [
      ['verify_passed', 'in_progress', hoursAgo(5)],
      ['file_saved:verify'],
    ]);
    db.state.pullRequests.push({ linkedTaskId: pending, state: 'open' });
    seedTask(false, [['auto_merged']]);

    const body = await evaluateAndGet();

    expect(body.denominators.knowledgeSuccessRateWithKB).toBe(0.333);
    expect(body.denominators.knowledgeSuccessRateWithoutKB).toBe(1);
    expect(body.denominators.knowledgePairedN).toBe(4);
    expect(body.denominators.knowledgeMissingRetainedN).toBe(1);
  });

  test.each([
    'verify_repair',
    'ci_repair',
    'research_critic_failed',
    'self_check_hold',
    'verify_repair_non_convergence',
    'blocked_escalated',
  ])('any listed bounce cause makes a completion a failure: %s', async (cause) => {
    // One bounce before the completion, and repeated rows with a bounce after it.
    seedTask(true, [['auto_merged'], bounce(cause, hoursAgo(5))]);
    seedTask(true, [['auto_merged'], ['auto_merged'], bounce(cause, hoursAgo(3)), bounce(cause)]);
    seedTask(false, [['auto_merged'], ['auto_merged']]);

    const body = await evaluateAndGet();

    expect(body.denominators.knowledgeSuccessRateWithKB).toBe(0);
    expect(body.denominators.knowledgeSuccessRateWithoutKB).toBe(1);
    expect(body.denominators.knowledgePairedN).toBe(3);
  });

  test('ignores unlisted causes and bounces outside the window', async () => {
    seedTask(true, [['auto_merged'], bounce('plan_critic_failed')]);
    seedTask(false, [['auto_merged'], bounce('verify_repair', hoursAgo(46 * 24))]);

    const body = await evaluateAndGet();

    expect(body.denominators.knowledgeSuccessRateWithKB).toBe(1);
    expect(body.denominators.knowledgeSuccessRateWithoutKB).toBe(1);
  });

  test('a bounce exactly at the window start counts', async () => {
    seedTask(true, [['auto_merged'], bounce('verify_repair', hoursAgo(45 * 24))]);
    seedTask(false, [['auto_merged']]);

    const body = await evaluateAndGet();

    expect(body.denominators.knowledgeSuccessRateWithKB).toBe(0);
    expect(body.denominators.knowledgeSuccessRateWithoutKB).toBe(1);
  });

  test('records nothing when the bounce-record read fails', async () => {
    seedTask(true, [['auto_merged']]);
    failBounceRead = true;

    expect(await evaluateAndRecordKnowledgeReuse({ now: NOW })).toBe(0);
    expect(fake.rows.some((r) => r.eventType === 'supervision_knowledge_reuse_eval')).toBe(false);
  });

  test('skips the bounce-record read when nothing completed', async () => {
    seedTask(true, [['phase_failed:implementer', 'blocked']]);

    expect(await evaluateAndRecordKnowledgeReuse({ now: NOW })).toBe(1);
    expect(bounceReads).toBe(0);
  });
});
