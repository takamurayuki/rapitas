/**
 * publish-harness (test support)
 *
 * An in-memory database and the doubles around the REAL publication entry points of task 1732:
 * the real PR stage (with a fake push / gh), transition log, merge hold, wait records and outage
 * state. Nothing touches GitHub, githubstatus.com, a real database or ports 3000/3001.
 * Call installPublishHarness() at the top of a test file, then import the modules dynamically.
 */
import { mock } from 'bun:test';
import type { AutoCommitPRResult, PublishOptions } from '../../publish/workflow-auto-commit-types';
import type { StatusSummary } from '../classify';

type Row = Record<string, unknown>;

export const TASK_ID = 40;
const AUTO_PR = { autoCommit: true, autoCreatePR: true, autoMergePR: false };

const freshTask = (): Row => ({
  id: TASK_ID,
  title: 't',
  status: 'in-progress',
  workflowStatus: 'verify_done',
  haltReason: null,
  autoRunExcluded: false,
  workflowDisabled: false,
  themeId: 1,
  workingDirectory: null,
  theme: { repositoryUrl: 'https://github.com/o/r', workingDirectory: null },
  githubPrId: null,
  prCreationLockedAt: null,
  parentId: null,
  updatedAt: new Date(0),
});

/** Mutable world every double reads. */
export const world = {
  task: freshTask(),
  transitions: [] as Row[],
  queue: [] as Row[],
  prs: [] as Row[],
  executionStatus: 'completed',
  worktree: 'C:/fake/wt' as string | null,
  verifySha: 'sha-v',
  tree: 'tree-1' as string | null,
  status: null as StatusSummary | null,
  pushOk: true,
  createOk: true,
  pushes: 0,
  creates: 0,
  /** The push / PR failure reads as "nothing to publish". */
  noDiff: false,
  /** Staged completion: a published task waits for its merge. */
  awaitStaged: true,
};

let clock = 0;
const nextDate = (): Date => new Date((clock = Math.max(Date.now(), clock + 1)));

/** Status page summary with Git Operations in the given state. */
export const statusOf = (git = 'operational'): StatusSummary => ({
  components: [{ name: 'Git Operations', status: git }],
  incidents: [],
});
export const OUTAGE = statusOf('major_outage');
export const HEALTHY = statusOf();

/** Reset the world between tests. */
export function resetWorld(): void {
  Object.assign(world, {
    task: freshTask(),
    transitions: [],
    queue: [],
    prs: [],
    executionStatus: 'completed',
    worktree: 'C:/fake/wt',
    verifySha: 'sha-v',
    tree: 'tree-1',
    status: HEALTHY,
    pushOk: true,
    createOk: true,
    pushes: 0,
    creates: 0,
    noDiff: false,
    awaitStaged: true,
  });
}

/** Link an already-open PR to the task. */
export function linkOpenPr(): void {
  world.prs.push({ prNumber: 7, url: 'https://github.com/o/r/pull/7', state: 'open' });
}

/** Causes of the recorded transitions, oldest first. */
export const causes = (): string[] => world.transitions.map((t) => t.cause as string);

/** Append a transition as another code path would. */
export function seedTransition(cause: string, extra: Row = {}): void {
  world.transitions.push({
    id: world.transitions.length + 1,
    taskId: TASK_ID,
    cause,
    toStatus: world.task.workflowStatus,
    metadata: '{}',
    createdAt: nextDate(),
    ...extra,
  });
}

function matches(row: Row, where: Row | undefined): boolean {
  return Object.entries(where ?? {}).every(([key, cond]) => {
    if (key === 'session' || key === 'task' || key === 'linkedTaskId') return true;
    if (key === 'NOT') return !matches(row, cond as Row);
    if (key === 'OR') return (cond as Row[]).some((c) => matches(row, c));
    const value = row[key];
    if (cond instanceof Date) return (value as Date)?.getTime() === cond.getTime();
    if (cond && typeof cond === 'object') {
      const c = cond as { in?: unknown[]; gt?: Date; gte?: Date; lt?: Date; not?: unknown };
      if (c.in) return c.in.includes(value);
      if (c.gt) return (value as Date) > c.gt;
      if (c.gte) return (value as Date) >= c.gte;
      if (c.lt) return !!value && (value as Date) < c.lt;
      if ('not' in c) return value !== c.not;
      return true;
    }
    return (value ?? null) === cond;
  });
}

type Args = { where?: Row; data?: Row };
const newestFirst = (where?: Row): Row[] =>
  world.transitions.filter((t) => matches(t, where)).reverse();

export const prisma = {
  task: {
    findUnique: async ({ where }: Args) => (matches(world.task, where) ? { ...world.task } : null),
    findMany: async () => [],
    update: async ({ where, data }: Args) => {
      if (!matches(world.task, where)) throw new Error('CAS lost');
      return { ...Object.assign(world.task, data) };
    },
    updateMany: async ({ where, data }: Args) => {
      if (!matches(world.task, where)) return { count: 0 };
      Object.assign(world.task, data);
      return { count: 1 };
    },
  },
  workflowTransition: {
    create: async ({ data }: Args) => {
      const row = { id: world.transitions.length + 1, ...data, createdAt: nextDate() };
      world.transitions.push(row);
      return row;
    },
    findFirst: async ({ where }: Args) => newestFirst(where)[0] ?? null,
    findMany: async ({ where }: Args) => {
      const ids = new Set(newestFirst(where).map((t) => t.taskId));
      return [...ids].map((taskId) => ({ taskId }));
    },
    count: async ({ where }: Args) => newestFirst(where).length,
    update: async () => ({}),
  },
  workflowQueueItem: {
    findFirst: async ({ where }: Args) => world.queue.find((q) => matches(q, where)) ?? null,
    updateMany: async ({ where, data }: Args) => {
      const hit = world.queue.filter((q) => matches(q, where));
      hit.forEach((q) => Object.assign(q, data));
      return { count: hit.length };
    },
  },
  themeAutoRun: { findFirst: async () => ({ enabled: true, status: 'running' }) },
  agentExecution: {
    // A `status` filter is the live-execution read; without one it is the latest execution.
    findFirst: async ({ where }: Args) =>
      where?.status && !matches({ status: world.executionStatus }, { status: where.status })
        ? null
        : { id: 1, status: world.executionStatus, startedAt: new Date() },
  },
  agentSession: { findFirst: async () => ({ worktreePath: world.worktree }) },
  workflowFile: {
    findFirst: async () => ({ sha256: world.verifySha }),
    findUnique: async () => ({ content: '# verify' }),
  },
  gitHubPullRequest: {
    findFirst: async ({ where }: Args) => world.prs.find((p) => matches(p, where)) ?? null,
  },
  notification: { findFirst: async () => null, create: async () => ({}) },
  $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => fn(prisma),
};

const pushResult = () => {
  world.pushes++;
  return world.pushOk
    ? { success: true }
    : { success: false, error: 'remote: Internal Server Error' };
};

/**
 * performAutoCommitAndPR double: the commit succeeds, then the REAL PR stage runs against the
 * fake push / gh.
 */
export const performAutoCommitAndPR = mock(
  async (
    taskId: number,
    verifyContent: string,
    opts: PublishOptions = {},
  ): Promise<AutoCommitPRResult> => {
    const { runPrCreationStage } = await import('../../publish/auto-commit-pr-stage');
    const result: AutoCommitPRResult = {
      requested: { ...AUTO_PR },
      autoCommitResult: { success: true, branch: 'feature/x', filesChanged: 1 },
      verdict: 'pass',
    };
    const early = await runPrCreationStage({
      taskId,
      task: { title: 't', theme: { repositoryUrl: 'https://github.com/o/r' } },
      verifyContent,
      orchestrator: {
        createPullRequest: async () => {
          world.creates++;
          if (!world.createOk) return { success: false, error: 'HTTP 502: Bad Gateway' };
          return { success: true, prUrl: 'https://github.com/o/r/pull/7', prNumber: 7 };
        },
      } as never,
      gitCwd: world.worktree ?? 'C:/fake/wt',
      branchName: 'feature/x',
      targetBranch: 'develop',
      result,
      outageWait: opts.outageWait,
      deps: {
        countCommitsAhead: async () => 1,
        isNoChangeCompletion: () => world.noDiff,
        pushExistingPrBranch: async () => pushResult(),
        logAutoPR: async () => {},
      },
    });
    return early ?? result;
  },
);

export const handleVerifyGateBlocked = mock(async () => ({}));

/** The publisher the review-hold override and the resume loop are handed. */
export const publisher = {
  performAutoCommitAndPR,
  isNoChangeCompletion: () => false,
  handleVerifyGateBlocked,
};

/** Install the module mocks. Must run before the modules under test are imported. */
export function installPublishHarness(): void {
  delete process.env.RAPITAS_DATA_DIR;
  const noop = { info() {}, warn() {}, error() {}, debug() {}, fatal() {} };
  const root = '../../../..';
  mock.module(`${root}/config/logger`, () => ({
    createLogger: () => noop,
    logger: noop,
    getBackendLogFilePath: () => 'unused',
  }));
  mock.module(`${root}/config/database`, () => ({
    prisma,
    ensureDatabaseConnection: async () => {},
  }));
  mock.module(`${root}/config`, () => ({ prisma, createLogger: () => noop }));
  mock.module(`${root}/services/observability`, () => ({
    logCycleEvent: () => {},
    getCycleLogFilePath: () => 'unused',
  }));
  mock.module(`${root}/services/github/pr-link`, () => ({
    linkAutoCreatedPr: async () => linkOpenPr(),
    resolveIntegrationId: async () => 1,
  }));
  mock.module(`${root}/services/agents/orchestrator/git-operations/pr/pr-draft-ops`, () => ({
    readyPullRequest: async () => true,
  }));
  mock.module('../../auto-merge-notify', () => ({ notify: async () => {} }));
  mock.module('../../publish/workflow-auto-commit-tree-identity', () => ({
    committedTreeIdentity: async () => world.tree,
    stagedTreeIdentity: async () => world.tree,
  }));
  mock.module('../../workflow-cli-executor-helpers', () => ({
    taskHasLinkedPr: async () => world.prs.length > 0,
    wasVerifyValidationFailureJustRecorded: async () => false,
  }));
  mock.module('../../verify-settle-artifact-recovery', () => ({
    isAwaitingRequiredMerge: async () => false,
    isAwaitingStagedPrCompletion: async () => world.awaitStaged,
  }));
  mock.module('../../verifier-eligibility', () => ({
    holdIfVerifierIneligible: async () => ({ outcome: 'ok', judgement: { status: 'eligible' } }),
    VERIFIER_ELIGIBILITY_DEFERRED_CAUSE: 'verifier_eligibility_deferred',
    VERIFIER_ELIGIBILITY_SETTLED_CAUSE: 'verifier_eligibility_settled',
  }));
  mock.module(`${root}/routes/workflow/workflow-auto-commit`, () => ({
    performAutoCommitAndPR,
    isNoChangeCompletion: () => false,
  }));
}

/** Wire the outage gate to the fake status page. */
export async function useFakeStatusPage(): Promise<void> {
  const gate = await import('../gate');
  const state = await import('../state');
  state._resetGithubOutageStateForTests();
  gate._setGithubOutageDepsForTests({ fetchStatus: async () => world.status });
}
