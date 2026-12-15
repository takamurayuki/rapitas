/**
 * merged-pr.test-support
 *
 * Test-only: a real SQLite database with only GitHub and the notifications faked,
 * plus a seeded CI-repair round, shared by the merged-PR wiring tests. Not
 * responsible for any assertion.
 *
 * NOTE: Import before any module under test — bun's mock.module only affects
 * modules loaded after it.
 */
import { mock } from 'bun:test';
import { installSqliteJuryHarness } from '../jury-review-run.sqlite.test-helpers';

export const { db, dispose } = installSqliteJuryHarness();

export const world = {
  merged: true,
  /** Transition cause whose write fails. */
  failCause: null as string | null,
  holdFails: false,
};

// The harness client, with the writes a test can break.
const transitions = new Proxy(db.workflowTransition, {
  get(target, prop) {
    if (prop === 'create') {
      return async (args: { data: { cause: string } }) => {
        if (args.data.cause === world.failCause) throw new Error('write failed');
        return target.create(args as never);
      };
    }
    return Reflect.get(target, prop);
  },
});
const prisma = new Proxy(db, {
  get(target, prop) {
    if (prop === 'workflowTransition') return transitions;
    if (prop === '$transaction' && world.holdFails) {
      return async () => {
        throw new Error('hold failed');
      };
    }
    const v = Reflect.get(target, prop);
    return typeof v === 'function' ? v.bind(target) : v;
  },
});
const noop = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../../config/database', () => ({
  prisma,
  ensureDatabaseConnection: async () => {},
}));
mock.module('../../../config', () => ({
  prisma,
  ensureDatabaseConnection: async () => {},
  createLogger: () => noop,
  logger: noop,
  getDbProvider: () => 'sqlite',
  getInsensitiveMode: () => undefined,
  getProjectRoot: () => process.cwd(),
}));

let integrationId = 0;
mock.module('../../github/pr-link', () => ({
  resolveIntegrationId: async () => integrationId,
  linkAutoCreatedPr: async () => null,
}));
export const readAuthoritativeMergeState = mock(async (_cwd: string, prNumber: number) => ({
  number: prNumber,
  state: world.merged ? 'MERGED' : 'OPEN',
  mergedAt: world.merged ? '2026-12-08T11:01:00Z' : null,
  baseRefName: 'develop',
}));
const mergeOps = await import('../../agents/orchestrator/git-operations/pr/pr-merge-ops');
mock.module('../../agents/orchestrator/git-operations/pr/pr-merge-ops', () => ({
  ...mergeOps,
  readAuthoritativeMergeState,
}));
mock.module('../auto-merge-notify', () => ({ notify: async () => {} }));
mock.module('../auto-merge-candidates', () => ({ findCandidates: async () => [] }));
mock.module('../auto-merge-baseline-drift', () => ({ checkBaselineDrift: async () => false }));
mock.module('../stale-pr-reaper', () => ({ reapStalePrs: async () => ({}) }));
mock.module('../pr-state-reconciler', () => ({ reconcilePrStates: async () => ({}) }));
export let prNumber = 2030;

/** A verified task whose merged PR is in an open CI-repair round. */
export async function seedRound(
  models = { verifier: 'claude-opus-5-5', implementer: 'claude-opus-5-5' },
) {
  prNumber++;
  const task = await db.task.create({
    data: {
      title: 'merged during ci repair',
      status: 'in-progress',
      workflowStatus: 'in_progress',
      githubPrId: prNumber,
    },
  });
  const integration = await db.gitHubIntegration.create({
    data: {
      repositoryUrl: `https://github.com/acme/repo-${prNumber}`,
      repositoryName: 'repo',
      ownerName: 'acme',
    },
  });
  integrationId = integration.id;
  await db.gitHubPullRequest.create({
    data: {
      integrationId,
      prNumber,
      title: 'pr',
      state: 'open',
      headBranch: 'bugfix/t1-fix',
      baseBranch: 'develop',
      authorLogin: 'bot',
      url: 'https://github.com/acme/repo/pull/1',
      linkedTaskId: task.id,
      lastSyncedAt: new Date(),
    },
  });
  const config = await db.developerModeConfig.create({ data: { taskId: task.id } });
  let at = Date.now() - 60_000;
  for (const role of ['implementer', 'verifier'] as const) {
    const session = await db.agentSession.create({
      data: { configId: config.id, mode: `workflow-${role}`, status: 'completed' },
    });
    await db.agentExecution.create({
      data: {
        sessionId: session.id,
        command: role,
        status: 'completed',
        modelName: models[role],
        createdAt: new Date((at += 1000)),
        startedAt: new Date(at),
      },
    });
  }
  for (const cause of ['file_saved:verify', 'verify_awaiting_required_merge', 'ci_repair']) {
    await db.workflowTransition.create({
      data: {
        taskId: task.id,
        toStatus: 'in_progress',
        actor: 'system',
        cause,
        metadata: '{}',
        createdAt: new Date((at += 1000)),
      },
    });
  }
  return task.id;
}

export const read = (id: number) => db.task.findUniqueOrThrow({ where: { id } });
export const count = (taskId: number, cause: string) =>
  db.workflowTransition.count({ where: { taskId, cause } });
