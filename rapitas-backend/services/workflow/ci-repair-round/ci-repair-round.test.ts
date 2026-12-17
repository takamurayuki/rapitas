/**
 * Acceptance 1 (task 1599) — a CI-repair round end to end, with the agent
 * launch and git faked: the implementer's fix reaches the PR branch before the
 * verifier starts, and the verifier context names the pushed head as the only
 * SHA whose CI may be judged. The pre-fix mode (publication and judge section
 * no-op'd) reproduces the 1585 bounce on the stale failed head; a rejected push
 * stops the round before any verifier runs.
 *
 * Run this file on its own: bun's mock.module is process-global.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import type { FakeRepo } from './ci-repair-publish.fixture';
import type { CiRepairPublishDeps } from './ci-repair-publish';
import type { RoundTransitionRow } from './round-state';

let rows: RoundTransitionRow[] = [];
let queueOwner: { id: number } | null = null;
let preFixMode = false;
let repo = {} as FakeRepo;

const db = {
  workflowQueueItem: { findFirst: async () => queueOwner },
  workflowTransition: { findMany: async () => [...rows], findFirst: async () => null },
  agentSession: { findFirst: async () => null },
  agentExecution: {
    findFirst: async () => null,
    findMany: async () => [],
    updateMany: async () => ({}),
  },
  task: {
    findUnique: async () => ({
      githubPrId: 77,
      theme: null,
      developerModeConfig: { agentSessions: [{ worktreePath: '/wt', branchName: BRANCH }] },
    }),
  },
  gitHubPullRequest: {
    findMany: async () => [
      { prNumber: 77, headBranch: BRANCH, baseBranch: 'develop', state: 'open' },
    ],
  },
};
mock.module('../../../config/database', () => ({
  prisma: db,
  ensureDatabaseConnection: async () => {},
}));
const actualConfig = await import('../../../config');
mock.module('../../../config', () => ({ ...actualConfig, prisma: db }));
mock.module('../../../config/logger', () => ({
  createLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
}));

// The judge section reads git live only when no publication was recorded; serve it the fake repo.
// NOTE: Capture the real function first — bun's mock.module patches the already-loaded
// namespace in place, so calling actualJudge.loadCiRepairJudgeSection here would recurse.
const actualJudge = { ...(await import('./judge-section')) };
const realLoad = actualJudge.loadCiRepairJudgeSection;
mock.module('./judge-section', () => ({
  ...actualJudge,
  loadCiRepairJudgeSection: (taskId: number) =>
    preFixMode ? Promise.resolve('') : realLoad(taskId, repoGit()),
}));

// Everything else the verifier context assembles is irrelevant here: empty sections.
const empty = async () => '';
// NOTE: No spread of the real module: loading it would pull its whole import graph into
// this process before the mocks exist, and nothing else here needs its other exports.
function stub(path: string, over: Record<string, unknown>) {
  mock.module(path, () => over);
}
stub('../workflow-stage-timing', {
  observeWorkflowStage: (_t: number, _n: string, fn: () => unknown) => fn(),
});
stub('../workflow-context-snapshot', {
  snapshotSection: (_t: number, _k: string, fn: () => unknown) => fn(),
});
stub('../workflow-file-utils', {
  readWorkflowFile: async () => null,
  cleanupRootWorkflowFiles: async () => {},
});
stub('../workflow-memory-context', { buildMemoryContext: empty });
stub('../phase-critic', { buildCriticLessonsSection: empty });
stub('../learning/repair-risk-tactic-section', { buildRepairRiskTacticSection: empty });
stub('../workflow-hypothesis-context', { buildHypothesisContext: empty });
stub('../workflow-gate-precision-context', { buildGatePrecisionContext: empty });
stub('../verify-previous-round', { buildPreviousRoundSection: empty });
stub('../workflow-context-metrics', { recordContextMetrics: async () => {} });
stub('../../memory/timeline', { appendEvent: async () => {} });

const { BRANCH, F, N, fakeDeps, firstRoundRows, makeRepo } =
  await import('./ci-repair-publish.fixture');
const { runPostProcessing } = await import('../workflow-cli-executor-postprocess');
const { buildVerifierContext } = await import('../workflow-verifier-context');
const { publishCiRepairFixBeforeVerify } = await import('./ci-repair-publish');

function repoGit(): CiRepairPublishDeps['git'] {
  return fakeDeps(repo, rows).git;
}

/** Publish deps over the fake repo whose records land in the shared transition log. */
function deps(blocked: number[]): CiRepairPublishDeps {
  return {
    ...fakeDeps(repo, rows),
    record: async (input) => {
      repo.records.push(input);
      rows.push({
        cause: input.cause,
        createdAt: new Date(10_000 + rows.length),
        metadata: JSON.stringify(input.metadata ?? {}),
      });
    },
    block: async (id) => void blocked.push(id),
  };
}

/** CI per SHA as GitHub would report it right after the push. */
const ciBySha: Record<string, 'failed' | 'pending'> = { [F]: 'failed', [N]: 'pending' };

/**
 * Faked verifier: follows the context's judge target; without one it follows the
 * pre-1599 instruction ("query the current PR head") against the remote head.
 */
function verifierVerdict(ctx: string): 'bounce' | 'pass' {
  const named = ctx.match(/Judge CI only on: ([0-9a-f]{40})/);
  if (named) return ciBySha[named[1]] === 'failed' ? 'bounce' : 'pass';
  if (ctx.includes('Do not judge CI on any SHA')) return 'pass';
  return ciBySha[repo.remote] === 'failed' ? 'bounce' : 'pass';
}

/** The implementer (agent launch faked) fixes the tree; then the executor's post-processing runs. */
async function implementerEnds(publish: (id: number) => Promise<boolean>, advances: number[]) {
  repo.dirty = ['src/fix.ts'];
  await runPostProcessing({
    taskId: 1599,
    transition: { role: 'implementer' } as never,
    session: { id: 1 },
    language: 'en',
    effectiveSuccess: true,
    phaseStatus: 'in_progress' as never,
    isInvestigationPhase: false,
    advanceWorkflow: async (id) => {
      advances.push(id);
      return { success: true } as never;
    },
    publishCiRepairFix: publish,
  });
}

const verifierCtx = () =>
  buildVerifierContext(
    1599,
    'verifier',
    { title: 't', description: null },
    'en',
    'standard',
    '# Task',
    { instruction: 'verify', planHeader: '', diffHeader: '' } as never,
    '',
  );

beforeEach(() => {
  rows = firstRoundRows(); // ci_repair recorded headSha=F
  repo = makeRepo({ dirty: [] });
  queueOwner = { id: 42 }; // the WorkflowRunner owns the item and starts the verifier itself
  preFixMode = false;
});

describe('CI-repair round: implementer end → verifier context', () => {
  test('fix is pushed before the verifier, which judges the new head N (not F)', async () => {
    const blocked: number[] = [];
    await implementerEnds((id) => publishCiRepairFixBeforeVerify(id, deps(blocked)), []);
    expect(repo.remote).toBe(N);
    expect(repo.pushes).toEqual([`${BRANCH}@${N}`]);
    expect(blocked).toEqual([]);

    const ctx = await verifierCtx();
    expect(ctx).toContain('## CI repair round: judge target');
    expect(ctx).toContain(`Judge CI only on: ${N}`);
    expect(ctx).not.toContain(`Judge CI only on: ${F}`);
    expect(verifierVerdict(ctx)).toBe('pass');
  });

  test('pre-fix mode: nothing is pushed and the verifier bounces on the stale head F', async () => {
    preFixMode = true;
    await implementerEnds(async () => true, []);
    expect(repo.remote).toBe(F);
    expect(repo.pushes).toEqual([]);

    const ctx = await verifierCtx();
    expect(ctx).not.toContain('## CI repair round: judge target');
    expect(verifierVerdict(ctx)).toBe('bounce');
  });

  test('push rejected: remote stays F, the task is blocked, and no verifier is started', async () => {
    queueOwner = null; // direct path: post-processing itself would start the verifier
    repo.remoteAhead = true;
    repo.mergeConflicts = true;
    const blocked: number[] = [];
    const advances: number[] = [];
    await implementerEnds((id) => publishCiRepairFixBeforeVerify(id, deps(blocked)), advances);
    await Bun.sleep(1100);
    expect(repo.remote).toBe(F);
    expect(blocked).toEqual([1599]);
    expect(advances).toEqual([]);
    expect(rows.at(-1)?.cause).toBe('ci_repair_publish_failed');

    const ctx = await verifierCtx();
    expect(ctx).not.toContain(`Judge CI only on: ${F}`);
    expect(ctx).toContain('Do not judge CI on any SHA');
  });

  test('record missing after a restart: the context re-reads git and still names N', async () => {
    repo = makeRepo({ local: N, remote: N, dirty: [] });
    const ctx = await verifierCtx();
    expect(ctx).toContain(`Judge CI only on: ${N}`);
  });
});
