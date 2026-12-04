/**
 * auto-merge-watcher.hold-records.test-support
 *
 * Test-only: a real SQLite database plus mocks for every module that reaches gh
 * or git, so the watcher's tick runs with the real guard, pre-merge decision and
 * transition recorder. Not responsible for any assertion.
 *
 * NOTE: bun's mock.module is process-global — import from one test file only.
 */
import { mock } from 'bun:test';
import * as actualChildProcess from 'node:child_process';
import { installSqliteJuryHarness } from './jury-review-run.sqlite.test-helpers';

export const { db, dispose } = installSqliteJuryHarness();

export const PR = 1892;
export const HEAD = 'a'.repeat(40);

/** Every warn line the code under test wrote. */
export const warns: Array<{ fields: Record<string, unknown>; msg: string }> = [];
const logger = {
  info: () => {},
  debug: () => {},
  error: () => {},
  warn: (fields: Record<string, unknown>, msg: string) => void warns.push({ fields, msg }),
};
// Overrides the harness's silent logger.
mock.module('../../config/logger', () => ({
  createLogger: () => logger,
  logger,
  getBackendLogFilePath: () => 'backend.log',
}));

// No test may reach a real gh or git.
const forbidden = () => {
  throw new Error('child_process must not be used by this test');
};
const childProcess = {
  ...actualChildProcess,
  exec: forbidden,
  execFile: forbidden,
  spawn: forbidden,
  execSync: forbidden,
  execFileSync: forbidden,
  spawnSync: forbidden,
};
mock.module('child_process', () => childProcess);
mock.module('node:child_process', () => childProcess);

type Gate = { ok: true } | { ok: false; reason: string; detail: string };
type MergeResult = {
  success: boolean;
  held?: boolean;
  retriable?: boolean;
  error?: string;
  mergeStrategy?: 'squash';
};
type Confirm = () => Promise<{ ok: true; headSha: string } | { ok: false; reason: string }>;

const initialWorld = () => ({
  bucket: 'pass' as 'pass' | 'pending' | 'unknown',
  mergeState: 'CLEAN',
  checksUnreadable: false,
  /** The duplicate lookup of a hold record fails. */
  holdLookupFails: false,
  draft: false as boolean | null,
  gate: { ok: true } as Gate,
  head: HEAD as string | null,
  protectedFiles: [] as string[],
  prUnreadable: false,
  verifierOk: true,
  /** Replaces the merge outcome; unset → confirm, then merged. */
  merge: null as null | (() => Promise<MergeResult>),
  candidates: [] as Array<Record<string, unknown>>,
});

export const world = initialWorld();

// Same client as the harness, except that the hold lookup can be made to fail.
const transitions = new Proxy(db.workflowTransition, {
  get(target, prop) {
    if (prop === 'findMany' && world.holdLookupFails) {
      return async () => {
        throw new Error('db down');
      };
    }
    return Reflect.get(target, prop);
  },
});
const prisma = new Proxy(db, {
  get: (target, prop) => (prop === 'workflowTransition' ? transitions : Reflect.get(target, prop)),
});
mock.module('../../config/database', () => ({ prisma, ensureDatabaseConnection: async () => {} }));

mock.module('./auto-merge-checks', () => ({
  blockingChecks: () => new Set(['test']),
  evaluateAutoMergeChecks: () => world.bucket,
  readPrChecks: async () =>
    world.checksUnreadable ? null : [{ name: 'test', bucket: world.bucket }],
  readMergeState: async () => world.mergeState,
  readIsDraft: async () => world.draft,
  readHeadSha: async () => world.head,
  readPrState: async () => 'open',
  updatePrBranch: async () => true,
  ghPath: () => 'gh',
}));
mock.module('./auto-merge-premerge-gate', () => ({
  evaluatePreMergeGate: async () => world.gate,
  RATCHET_CHECK_NAME: 'ratchet-check',
}));
export const mergePullRequest = mock(async (...args: unknown[]): Promise<MergeResult> => {
  if (world.merge) return world.merge();
  const verdict = await (args[5] as { confirm: Confirm }).confirm();
  if (!verdict.ok) return { success: false, held: true, error: verdict.reason };
  return { success: true, mergeStrategy: 'squash' };
});
mock.module('../agents/orchestrator/git-operations/pr/branch-pr-ops', () => ({
  mergePullRequest,
}));
mock.module('./auto-run/open-pr-files-cache-decision', () => ({
  fetchPrDecisionState: async () => {
    if (world.prUnreadable) throw new Error('gh failed');
    return { state: 'OPEN', files: world.protectedFiles, headSha: HEAD, reviews: [] };
  },
}));
mock.module('../agents/orchestrator/git-operations/pr/pr-draft-ops', () => ({
  readyPullRequest: async () => true,
}));
mock.module('./code-scanning', () => ({
  collectCodeqlRepair: async () => ({ kind: 'none' }),
  CODEQL_CHECK_NAME: 'CodeQL',
}));
mock.module('./auto-merge-candidates', () => ({ findCandidates: async () => world.candidates }));
mock.module('./auto-merge-recovery', () => ({ recoverMergedTasks: async () => [] }));
mock.module('./auto-merge-baseline-drift', () => ({ checkBaselineDrift: async () => false }));
mock.module('./stale-pr-reaper', () => ({ reapStalePrs: async () => ({}) }));
mock.module('./pr-state-reconciler', () => ({ reconcilePrStates: async () => ({}) }));
export const handleCiFailure = mock(async () => {});
mock.module('./auto-merge-ci-failure', () => ({ handleCiFailure }));
mock.module('./auto-merge-notify', () => ({ notify: async () => {} }));
mock.module('./verifier-completion-check', () => ({
  verifierConfirmedForCompletion: async () => world.verifierOk,
}));
export const completeTaskRow = mock(async () => true);
mock.module('./auto-merge-completion', () => ({ completeTaskRow }));
mock.module('../github/conflict-task', () => ({
  fileConflictResolutionTask: async () => ({ created: false, taskId: null }),
}));
mock.module('../github/pr-link', () => ({
  resolveIntegrationId: async () => 1,
  linkAutoCreatedPr: async () => null,
}));

/** Restore the default world: a green, mergeable PR. */
export function resetWorld(): void {
  Object.assign(world, initialWorld());
  warns.length = 0;
  mergePullRequest.mockClear();
  handleCiFailure.mockClear();
  completeTaskRow.mockClear();
}

/**
 * A task parked at verify_done in a running theme, as the only candidate.
 *
 * @param over - Candidate overrides / 候補の上書き
 * @returns Task and theme ids / タスクIDとテーマID
 */
export async function seedCandidate(
  over: Record<string, unknown> = {},
): Promise<{ taskId: number; themeId: number }> {
  const theme = await db.theme.create({ data: { name: `held-${crypto.randomUUID()}` } });
  await db.themeAutoRun.create({
    data: { themeId: theme.id, enabled: true, status: 'running' },
  });
  const task = await db.task.create({
    data: { title: 't', status: 'in-progress', workflowStatus: 'verify_done', themeId: theme.id },
  });
  world.candidates = [
    {
      taskId: task.id,
      taskTitle: 't',
      prNumber: PR,
      baseBranch: 'develop',
      cwd: '/repo',
      threshold: 5,
      completedAt: new Date(),
      mode: 'merge',
      integrationId: 1,
      repository: 'owner/repo',
      ...over,
    },
  ];
  return { taskId: task.id, themeId: theme.id };
}

/**
 * Rows of one cause for a task, oldest first, with parsed metadata.
 *
 * @param taskId - Task / タスクID
 * @param cause - Transition cause / 原因
 * @returns Rows / 行
 */
export async function rowsOf(taskId: number, cause = 'auto_merge_held') {
  const rows = await db.workflowTransition.findMany({
    where: { taskId, cause },
    orderBy: { id: 'asc' },
  });
  return rows.map((row) => ({ ...row, meta: JSON.parse(row.metadata ?? '{}') }));
}

/** The hold warnings written so far. */
export const holdWarns = () => warns.filter((w) => w.msg === '[auto-merge] CI-green PR held');
