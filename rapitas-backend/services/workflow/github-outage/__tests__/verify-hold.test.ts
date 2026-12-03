/**
 * github-outage — the verify-repair hold and the slot (task 1731, acceptance 2/4, decision d1=B)
 *
 * Through the REAL attemptVerifyRepair: during an outage, a PR task whose latest self-verify passed
 * on exactly the PR head is parked in the ordinary CI-wait shape (no verify_repair row, no
 * self-verify miss) and the REAL readTaskAwaitingCi → releaseAwaitingCiSlot then hands its slot to
 * the next task. Everything else bounces exactly as before. gh and the database are fakes.
 */
import { describe, test, expect, beforeAll, beforeEach, mock } from 'bun:test';
import { tmpdir } from 'node:os';
import type { PrismaClient } from '../../../../generated/prisma-postgres';

interface Transition {
  taskId: number;
  cause: string;
  toStatus: string;
  metadata?: Record<string, unknown>;
}
const task = {
  id: 301,
  status: 'in-progress',
  workflowStatus: 'in_progress' as string,
  haltReason: null as string | null,
  autoRunExcluded: false,
  githubPrId: 31 as number | null,
  workingDirectory: tmpdir(),
  theme: null,
  updatedAt: new Date('2026-12-03T00:00:00Z'),
};
const transitions: Transition[] = [];

const prisma = {
  task: {
    findUnique: async () => ({ ...task }),
  },
  workflowTransition: {
    findFirst: async () => {
      const last = transitions.at(-1);
      return last ? { cause: last.cause, toStatus: last.toStatus } : null;
    },
  },
  workflowQueueItem: {
    findMany: async () => [{ id: 1 }],
    findFirst: async () => null,
  },
  agentExecution: { findFirst: async () => ({ id: 5 }) },
  $transaction: async <T>(fn: (tx: unknown) => Promise<T>) =>
    fn({
      task: {
        updateMany: async ({
          where,
          data,
        }: {
          where: Record<string, unknown>;
          data: Record<string, unknown>;
        }) => {
          const statusIn = (where.status as { in: string[] }).in;
          const ok =
            where.workflowStatus === task.workflowStatus &&
            statusIn.includes(task.status) &&
            (where.autoRunExcluded === undefined || where.autoRunExcluded === task.autoRunExcluded);
          if (ok) Object.assign(task, data);
          return { count: ok ? 1 : 0 };
        },
      },
      workflowQueueItem: { updateMany: async () => ({ count: 1 }) },
    }),
};

const noopLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../../../config/logger', () => ({
  createLogger: () => noopLogger,
  logger: noopLogger,
}));
mock.module('../../../../config/database', () => ({
  prisma,
  ensureDatabaseConnection: async () => {},
}));
mock.module('../../../../config', () => ({
  prisma,
  logger: noopLogger,
  createLogger: () => noopLogger,
}));
mock.module('../../../observability', () => ({
  logCycleEvent: () => {},
  getCycleLogFilePath: () => '',
}));
mock.module('../../transition-recorder', () => ({
  recordTransition: async (t: Transition) => {
    transitions.push(t);
  },
}));

// verify-self-repair's own collaborators: only the bounce outcome matters here.
const commitVerifyRepair = mock(async (..._a: unknown[]) => ({
  committed: true,
  attempt: 1,
  newStatus: 'in_progress',
  updatedAt: new Date(),
}));
const recordRepairMisses = mock(async (..._a: unknown[]) => {});
mock.module('../../verify-repair-commit', () => ({ commitVerifyRepair }));
mock.module('../../self-verify-miss', () => ({
  recordRepairMisses,
  recordSelfVerifyMiss: async () => {},
  findPassingJob: async () => null,
}));
mock.module('../../blocked-task-policy', () => ({
  VERIFY_NON_CONVERGENCE_CAUSE: 'verify_non_convergence',
  VERIFY_REPAIR_LIFETIME_CAUSE: 'verify_repair_lifetime',
  MAX_VERIFY_REPAIR_LIFETIME: 15,
}));
mock.module('../../verify-self-repair-budget', () => ({
  resolveMaxRepairs: async () => 5,
  countPriorRepairs: async () => 0,
  countLifetimeRepairs: async () => 0,
  detectRepairNonConvergence: async () => ({ cutoff: false }),
  resolveRepairWindowStart: async () => null,
}));
mock.module('../../verify-self-repair-resume', () => ({
  ensureRunnerResumes: async () => {},
  resolveRepairCaller: () => 'test',
}));
mock.module('../../verify-unresolved-issues', () => ({ buildUnchangedUnresolvedDetail: () => '' }));
mock.module('../../verify-invariant-repair', () => ({ attemptInvariantCutoff: async () => false }));
mock.module('../../../agents/review-cost-rows', () => ({ NOT_REVIEW_COST_ROW: {} }));
mock.module('../../verify-tamper-verdict', () => ({
  isTamperOnlyVerdict: () => false,
  recordRepairCutoff: async () => {},
  resolveImplementEntryStatus: () => 'in_progress',
  hasFreshVerifyRejection: async () => false,
}));

// The slot hand-back's own collaborators (task 1568 covers them); the CI-wait judgement is real.
const selectAndEnqueueNextTask = mock(async (..._a: unknown[]) => {});
mock.module('../../auto-run/awaiting-ci-release-txn', () => ({
  handBackAwaitingCiItems: async () => ({ result: 'released', count: 1 }),
}));
mock.module('../../auto-run/queue-wait-exemption', () => ({
  liveOrQueuedBehind: async () => false,
}));
mock.module('../../auto-run/parallel/theme-active-set', () => ({
  releaseThemeSlot: async () => 'head_removed',
  retrackThemeSlot: async () => {},
}));
mock.module('../../auto-run/auto-run-lifecycle', () => ({ broadcastAutoRunUpdateImpl: () => {} }));
mock.module('../../auto-run/auto-run-advance-select', () => ({ selectAndEnqueueNextTask }));

let attemptVerifyRepair: typeof import('../../verify-self-repair').attemptVerifyRepair;
let gate: typeof import('../gate');
let state: typeof import('../state');
let hold: typeof import('../verify-hold');

const OUTAGE = { components: [{ name: 'Actions', status: 'major_outage' }], incidents: [] };
let status: unknown = OUTAGE;
let prHead: { sha: string; repo: string } | null = {
  sha: 'sha-pr',
  repo: 'https://github.com/o/r',
};
let passing: { runId: string; revision: string | null } | null = {
  runId: 'run-1',
  revision: 'sha-pr',
};

beforeAll(async () => {
  attemptVerifyRepair = (await import('../../verify-self-repair')).attemptVerifyRepair;
  gate = await import('../gate');
  state = await import('../state');
  hold = await import('../verify-hold');
});

beforeEach(async () => {
  Object.assign(task, {
    status: 'in-progress',
    workflowStatus: 'in_progress',
    autoRunExcluded: false,
    githubPrId: 31,
  });
  transitions.length = 0;
  commitVerifyRepair.mockClear();
  recordRepairMisses.mockClear();
  selectAndEnqueueNextTask.mockClear();
  status = OUTAGE;
  prHead = { sha: 'sha-pr', repo: 'https://github.com/o/r' };
  passing = { runId: 'run-1', revision: 'sha-pr' };
  state._resetGithubOutageStateForTests();
  gate._setGithubOutageDepsForTests({
    now: () => Date.parse('2026-12-03T00:00:00Z'),
    fetchStatus: async () => status as never,
    readPrHead: async () => prHead,
  });
  hold._setPassingRunLookupForTests(async () => passing);
  await gate.observeGithubOutage();
});

const reject = (status: string | null = 'in_progress', grounds?: { missGate?: 'none' }) =>
  attemptVerifyRepair(301, status, 'CI failed: Test and Lint', 'verify body', grounds);

const bounced = () => commitVerifyRepair.mock.calls.length === 1;

describe('held during an outage', () => {
  test('self-verify passed on the PR head: parked, no verify_repair, no miss, reason recorded', async () => {
    expect(await reject()).toEqual({ bounced: false, stale: true });
    expect(commitVerifyRepair).toHaveBeenCalledTimes(0);
    expect(recordRepairMisses).toHaveBeenCalledTimes(0);
    expect(task.workflowStatus).toBe('verify_done');
    const t = transitions.at(-1);
    expect(t?.cause).toBe('verify_awaiting_required_merge');
    expect(t?.metadata).toMatchObject({
      source: 'github_outage_verify_hold',
      waitReason: 'github_outage',
      headSha: 'sha-pr',
    });
  });

  test('the parked task reads as waiting for CI, and its slot goes to the next task', async () => {
    await reject();
    const { readTaskAwaitingCi } = await import('../../awaiting-ci-lookup');
    expect(await readTaskAwaitingCi(301, prisma as never)).toBe(true);
    const { releaseAwaitingCiSlot } = await import('../../auto-run/auto-run-release-awaiting-ci');
    const handled = await releaseAwaitingCiSlot(
      prisma as unknown as PrismaClient,
      1,
      301,
      'priority',
      1,
      new Map(),
    );
    expect(handled).toBe(true);
    expect(selectAndEnqueueNextTask).toHaveBeenCalledTimes(1);
  });

  test('an operator exclusion landing first wins: no hold, bounce as before', async () => {
    task.autoRunExcluded = true;
    await reject();
    expect(bounced()).toBe(true);
  });
});

describe('bounces exactly as before', () => {
  const cases: [string, () => void, string | null, { missGate?: 'none' }?][] = [
    ['the latest self-verify failed (reproduces locally)', () => (passing = null), 'in_progress'],
    [
      'the self-verify ran on a different commit than the PR head',
      () => (passing = { runId: 'r', revision: 'sha-old' }),
      'in_progress',
    ],
    ['the PR head cannot be read', () => (prHead = null), 'in_progress'],
    ['the task has no PR', () => (task.githubPrId = null), 'in_progress'],
    ['a merge conflict (missGate none)', () => {}, 'in_progress', { missGate: 'none' }],
    [
      'the pre-publication gate (verify_done)',
      () => (task.workflowStatus = 'verify_done'),
      'verify_done',
    ],
  ];
  for (const [name, arrange, status, grounds] of cases) {
    test(name, async () => {
      arrange();
      await reject(status, grounds);
      expect(bounced()).toBe(true);
      expect(transitions.some((t) => t.metadata?.waitReason === 'github_outage')).toBe(false);
    });
  }

  test('no outage', async () => {
    state._resetGithubOutageStateForTests();
    await reject();
    expect(bounced()).toBe(true);
  });

  test('suspected only in another repository', async () => {
    state._resetGithubOutageStateForTests();
    state.getOutageState().episode = {
      id: 'gh-1',
      kind: 'suspected',
      startedAt: 0,
      reasons: [],
      noneStreak: 0,
      suspectedRepos: ['https://github.com/o/other'],
    };
    await reject();
    expect(bounced()).toBe(true);
  });

  test('suspected in the PR repository: held', async () => {
    state._resetGithubOutageStateForTests();
    state.getOutageState().episode = {
      id: 'gh-2',
      kind: 'suspected',
      startedAt: 0,
      reasons: [],
      noneStreak: 0,
      suspectedRepos: ['https://github.com/o/r'],
    };
    expect(await reject()).toEqual({ bounced: false, stale: true });
    expect(bounced()).toBe(false);
  });
});
