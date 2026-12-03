/**
 * Acceptance 2 of task 1747 end to end — a CI-repair round whose cause was
 * outside the code is closed by the real AutoMergeWatcher tick
 * (settleCiRepairRounds → findCandidates → decideTerminalState →
 * canContinueAutoMerge → merge), against an in-memory DB. Only git / gh reads
 * are faked: the settle probe and the modules that reach GitHub. Run this file
 * on its own: bun's mock.module is process-global.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

interface Row {
  id: number;
  taskId: number;
  cause: string;
  fromStatus?: string | null;
  toStatus: string;
  createdAt: Date;
  metadata: string | null;
}
interface QItem {
  id: number;
  taskId: number;
  status: string;
  currentPhase: string;
  priority: number;
  result: string | null;
}
type TaskRow = Record<string, unknown> & { status: string; workflowStatus: string };

const TASK = 1747;
const PR = 1896;
const A = 'a'.repeat(40); // PR head as GitHub reports it (auto-merge-checks mock)
const V = 'b'.repeat(40); // verified commit
let task: TaskRow;
let rows: Row[] = [];
let items: QItem[] = [];
let logs: Array<{ taskId: number; action: string; metadata: string; createdAt: Date }> = [];
let runningAgents = 0;
let beforeTx: (() => void) | null = null;
let clock = 0;
const at = () => new Date(1_800_000_000_000 + ++clock * 1000);
const add = (cause: string, toStatus = 'in_progress', metadata: object = {}) =>
  rows.push({
    id: rows.length + 1,
    taskId: TASK,
    cause,
    toStatus,
    createdAt: at(),
    metadata: JSON.stringify(metadata),
  });

const pickCols = (r: Row, sel: object) =>
  Object.fromEntries(Object.keys(sel).map((k) => [k, r[k as keyof Row]]));
type DateWhere = { gte?: Date; gt?: Date; lt?: Date };
type Where = { taskId?: number; cause?: string | { in: string[] }; createdAt?: DateWhere };
const inDate = (d: Date, w?: DateWhere) =>
  !w || ((!w.gte || d >= w.gte) && (!w.gt || d > w.gt) && (!w.lt || d < w.lt));
function matching(where: Where): Row[] {
  return rows
    .filter((r) => where.taskId == null || r.taskId === where.taskId)
    .filter((r) =>
      where.cause == null
        ? true
        : typeof where.cause === 'string'
          ? r.cause === where.cause
          : where.cause.in.includes(r.cause),
    )
    .filter((r) => inDate(r.createdAt, where.createdAt))
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
}

function taskMatches(where: Record<string, unknown>): boolean {
  if (where.id != null && where.id !== TASK) return false;
  for (const f of [
    'status',
    'workflowStatus',
    'autoRunExcluded',
    'haltReason',
    'workflowDisabled',
  ]) {
    if (!(f in where)) continue;
    const w = where[f];
    if (w && typeof w === 'object' && 'in' in w) {
      if (!(w as { in: unknown[] }).in.includes(task[f])) return false;
    } else if (task[f] !== w) return false;
  }
  return true;
}

type QWhere = {
  id?: number;
  taskId?: number;
  status?: string | { in: string[] };
  currentPhase?: { not: string };
};
const qMatch = (w: QWhere) =>
  items.filter(
    (i) =>
      (w.id == null || i.id === w.id) &&
      (w.taskId == null || i.taskId === w.taskId) &&
      (w.status == null ||
        (typeof w.status === 'string' ? i.status === w.status : w.status.in.includes(i.status))) &&
      (!w.currentPhase || i.currentPhase !== w.currentPhase.not),
  );

const db = {
  gitHubPullRequest: {
    findMany: async () => [
      {
        prNumber: PR,
        baseBranch: 'develop',
        linkedTaskId: TASK,
        integrationId: 1,
        integration: { ownerName: 'owner', repositoryName: 'repo' },
      },
    ],
    findFirst: async () => ({ title: 'pr', headBranch: 'bugfix/t1747', baseBranch: 'develop' }),
    updateMany: async () => ({ count: 1 }),
  },
  task: {
    findMany: async () => [],
    findUnique: async () => ({ ...task }),
    findFirst: async () => ({ workspaceId: null }),
    updateMany: async (a: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
      if (!taskMatches(a.where)) return { count: 0 };
      Object.assign(task, a.data);
      return { count: 1 };
    },
  },
  taskDeliverableCompletion: {
    findFirst: async () => null,
    create: async () => ({}),
    updateMany: async () => ({ count: 0 }),
    deleteMany: async () => ({ count: 0 }),
  },
  workflowQueueItem: {
    findMany: async (a: { where: QWhere }) => qMatch(a.where).map((i) => ({ ...i })),
    count: async (a: { where: QWhere }) => qMatch(a.where).length,
    updateMany: async (a: { where: QWhere; data: Partial<QItem> }) => {
      const hit = qMatch(a.where);
      for (const i of hit) Object.assign(i, a.data);
      return { count: hit.length };
    },
  },
  workflowTransition: {
    count: async (a: { where: Where }) => matching(a.where).length,
    findFirst: async (a: { where: Where }) => matching(a.where)[0] ?? null,
    // Honours select, so a column the production read leaves out is absent here too.
    findMany: async (a: { where: Where; select?: Partial<Record<keyof Row, true>> }) =>
      matching(a.where).map((r) => (a.select ? pickCols(r, a.select) : r)),
    create: async (a: { data: Omit<Row, 'id' | 'createdAt'> }) => {
      rows.push({ ...a.data, id: rows.length + 1, createdAt: at() });
      return {};
    },
  },
  activityLog: {
    findFirst: async (a: { where: { taskId: number; action: string; createdAt?: DateWhere } }) =>
      logs
        .filter((l) => l.taskId === a.where.taskId && l.action === a.where.action)
        .filter((l) => inDate(l.createdAt, a.where.createdAt))
        .sort((x, y) => y.createdAt.getTime() - x.createdAt.getTime())[0] ?? null,
    create: async (a: { data: { taskId: number; action: string; metadata: string } }) => {
      logs.push({ ...a.data, createdAt: at() });
      return {};
    },
  },
  agentExecutionConfig: { findUnique: async () => null },
  userSettings: { findFirst: async () => null },
  themeAutoRun: { findFirst: async () => null },
  agentExecution: {
    findFirst: async () => ({ id: 1, status: 'completed', startedAt: null }),
    count: async () => runningAgents,
  },
  notification: { findFirst: async () => null, create: async () => ({}) },
  $transaction: async <T>(fn: (tx: unknown) => Promise<T>) => {
    beforeTx?.();
    const snapshot = { task: { ...task }, rows: [...rows], items: items.map((i) => ({ ...i })) };
    try {
      return await fn(db);
    } catch (err) {
      task = snapshot.task;
      rows = snapshot.rows;
      items = snapshot.items;
      throw err;
    }
  },
};

mock.module('../../../config/database', () => ({
  prisma: db,
  ensureDatabaseConnection: async () => {},
}));
mock.module('../../../config/logger', () => ({
  createLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
}));

const mergePullRequest = mock(async () => ({ success: true, mergeStrategy: 'squash' }));
mock.module('../../agents/orchestrator/git-operations/pr/branch-pr-ops', () => ({
  createBranch: async () => {},
  FOREIGN_PR_ERROR_PREFIX: 'foreign-pr:',
  createPullRequest: async () => ({ success: false }),
  mergePullRequest,
  revertChanges: async () => {},
}));
mock.module('../auto-merge-checks', () => ({
  blockingChecks: () => new Set(['CI']),
  ghPath: () => 'gh',
  evaluateAutoMergeChecks: () => 'pass',
  readPrChecks: async () => [{ name: 'CI', bucket: 'pass' }],
  readMergeState: async () => 'CLEAN',
  readPrState: async () => 'OPEN',
  updatePrBranch: async () => ({ success: true }),
  readHeadSha: async () => A,
  readIsDraft: async () => false,
}));
mock.module('../auto-merge-premerge-gate', () => ({
  RATCHET_CHECK_NAME: 'file-size ratchet',
  runRatchetAtRef: async () => ({ ok: true }),
  evaluatePreMergeGate: async () => ({ ok: true }),
}));
mock.module('../auto-merge-baseline-drift', () => ({
  checkBaselineDrift: async () => {},
  resetBaselineDriftState: () => {},
}));
mock.module('../auto-merge-recovery', () => ({
  isConflictResolutionTaskFor: () => false,
  recoverMergedTasks: async () => [],
}));
mock.module('../stale-pr-reaper', () => ({ MAX_REAP_PER_TICK: 3, reapStalePrs: async () => ({}) }));
mock.module('../pr-state-reconciler', () => ({
  RECHECK_INTERVAL_MS: 1,
  MAX_CHECKS_PER_TICK: 1,
  reconcilePrStates: async () => ({}),
}));
mock.module('../../github/pr-link', () => ({
  resolveIntegrationId: async () => 1,
  ensureIntegrationId: async () => 1,
  linkAutoCreatedPr: async () => null,
}));
mock.module('../auto-merge-notify', () => ({ notify: async () => {} }));
const candidateLink = await import('../auto-merge-candidate-link');
mock.module('../auto-merge-candidate-link', () => ({
  ...candidateLink,
  defaultCandidateDeps: { checkoutRepository: async () => 'owner/repo' },
}));
mock.module('../verifier-completion-check', () => ({
  verifierConfirmedForCompletion: async () => true,
}));
mock.module('../auto-merge-pending-timeout', () => ({
  PENDING_TIMEOUT_MS: 1,
  handlePendingTimeout: async () => 'waiting',
}));

const { AutoMergeWatcher } = await import('../auto-merge-watcher');
const settle = await import('./settle');
const { resetExhaustedRecheckCooldowns } = await import('../auto-merge-exhaustion');
const tick = () => AutoMergeWatcher.getInstance().tick();

let relation: 'same' | 'merge_only' | 'task_changes' = 'merge_only';
let prHeads: string[] = [];
const probe = {
  resolveTarget: async () => ({
    prNumber: PR,
    branch: 'bugfix/t1747',
    cwd: process.cwd(),
    baseBranch: 'develop',
  }),
  readPrHead: async () => prHeads.shift() ?? A,
  readChecks: async () => [{ name: 'CI', bucket: 'pass' }],
  readGatesText: () => JSON.stringify({ checks: [{ name: 'CI', mode: 'required' }] }),
  classify: async () => ({ relation, mergeCommits: relation === 'merge_only' ? [A] : [] }),
  readWorktree: async () => ({ ok: true as const }),
};

const causes = () => rows.map((r) => r.cause);
const settledMeta = () =>
  JSON.parse(rows.find((r) => r.cause === 'ci_repair_settled')?.metadata ?? 'null');

beforeEach(() => {
  rows = [];
  logs = [];
  clock = 0;
  runningAgents = 0;
  beforeTx = null;
  relation = 'merge_only';
  prHeads = [];
  mergePullRequest.mockClear();
  settle.__resetSettleCooldowns();
  settle.__setSettleProbeForTests(probe);
  resetExhaustedRecheckCooldowns();
  task = {
    id: TASK,
    title: 'settle a ci repair round',
    status: 'in-progress',
    workflowStatus: 'plan_approved',
    completedAt: null,
    workingDirectory: process.cwd(),
    theme: null,
    themeId: null,
    autoCommit: true,
    autoCreatePR: true,
    autoMergePR: true,
    autoRunExcluded: false,
    haltReason: null,
    workflowDisabled: false,
  };
  items = [
    {
      id: 9,
      taskId: TASK,
      status: 'queued',
      currentPhase: 'implement',
      priority: 60,
      result: JSON.stringify({
        ciRepairAdmission: { transitionId: 3, attempt: 1, state: 'active' },
      }),
    },
  ];
  // Verified and held, then CI failed on a flaky gate and ci-self-repair sent it back.
  add('verify_passed_awaiting_ci', 'verify_done', { publishedHead: V });
  add('verify_awaiting_required_merge', 'verify_done');
  add('ci_repair', 'plan_approved', { headSha: A });
});

describe('CI-repair round settled by the watcher', () => {
  test('T1 plan_approved, required green, develop merged only → settled and merged in one tick', async () => {
    await tick();
    expect(causes()).toContain('ci_repair_settled');
    const settledAt = causes().indexOf('ci_repair_settled');
    expect(causes()[settledAt + 1]).toBe('verify_awaiting_required_merge');
    expect(settledMeta()).toMatchObject({
      prHead: A,
      verifiedHead: V,
      verifiedHeadSource: 'published',
      relation: 'merge_only',
      failedHead: A,
      fromStatus: 'plan_approved',
      required: ['CI:pass'],
      cancelledQueueItemIds: [9],
    });
    expect(items[0].status).toBe('cancelled');
    expect(mergePullRequest).toHaveBeenCalledTimes(1);
    expect(task).toMatchObject({ status: 'done', workflowStatus: 'completed' });
  });

  test('T2 parked auto_merge_exhausted on the same head (no diff) → park lifted and merged', async () => {
    add('auto_merge_exhausted', 'plan_approved', {
      reason: 'ci repair produced no diff (head unchanged since last bounce)',
      headSha: A,
    });
    // Closed on one pass (as before a restart), merged on the next tick.
    expect(await settle.settleCiRepairRounds()).toEqual([TASK]);
    expect(mergePullRequest).not.toHaveBeenCalled();
    await tick();
    expect(mergePullRequest).toHaveBeenCalledTimes(1);
    expect(task.workflowStatus).toBe('completed');
  });

  test('T2b parked "ci failed (repairs exhausted)" on the same head → merged in the same tick', async () => {
    add('auto_merge_exhausted', 'plan_approved', {
      reason: 'ci failed (repairs exhausted)',
      headSha: A,
    });
    await tick();
    expect(mergePullRequest).toHaveBeenCalledTimes(1);
  });

  test('T3 (control) a conflict park is not lifted by the settle', async () => {
    add('auto_merge_exhausted', 'plan_approved', {
      reason: 'conflict unresolved after 2 resolution tasks',
      headSha: A,
    });
    await tick();
    expect(causes()).toContain('ci_repair_settled');
    expect(mergePullRequest).not.toHaveBeenCalled();
  });

  test('T3b (control) without the settle the same-head CI park stays parked', async () => {
    task.workflowStatus = 'verify_done';
    add('verify_awaiting_required_merge', 'verify_done'); // round closed some other way
    add('auto_merge_exhausted', 'verify_done', {
      reason: 'ci failed (repairs exhausted)',
      headSha: A,
    });
    await tick();
    expect(causes()).not.toContain('ci_repair_settled');
    expect(mergePullRequest).not.toHaveBeenCalled();
  });

  test('T4 (control) task changes on the head → nothing written, not merged, reason logged once', async () => {
    relation = 'task_changes';
    await tick();
    settle.__resetSettleCooldowns();
    await tick();
    expect(causes()).not.toContain('ci_repair_settled');
    expect(causes().filter((c) => c === 'verify_awaiting_required_merge')).toHaveLength(1);
    expect(items[0].status).toBe('queued');
    expect(mergePullRequest).not.toHaveBeenCalled();
    expect(logs.map((l) => JSON.parse(l.metadata))).toEqual([
      { reason: 'task_changes', prHead: A },
    ]);
  });
});

describe('state and interrupts', () => {
  const settledNothing = () => {
    expect(causes()).not.toContain('ci_repair_settled');
    expect(task.workflowStatus).toBe('plan_approved');
    expect(items[0].status).toBe('queued');
  };

  test('the repair item was dispatched just before the transaction → rolled back', async () => {
    beforeTx = () => Object.assign(items[0], { status: 'running' });
    expect(await settle.settleCiRepairRounds()).toEqual([]);
    expect(causes()).not.toContain('ci_repair_settled');
    expect(task.workflowStatus).toBe('plan_approved');
  });

  test('an agent started just before the transaction → rolled back (re-counted inside)', async () => {
    beforeTx = () => void (runningAgents = 1);
    expect(await settle.settleCiRepairRounds()).toEqual([]);
    settledNothing();
  });

  test('the CI park reasons the settle lifts are the ones auto-merge-ci-failure writes', async () => {
    const { readFileSync } = await import('fs');
    const { join } = await import('path');
    const src = readFileSync(join(import.meta.dir, '..', 'auto-merge-ci-failure.ts'), 'utf8');
    expect(src).toContain("'ci repair produced no diff (head unchanged since last bounce)'");
    expect(src).toContain("'ci failed (repairs exhausted)'");
    expect(settle.CI_REPAIR_SETTLED_CAUSE).toBe('ci_repair_settled');
  });

  test('the task changed state just before the transaction (CAS lost) → nothing written', async () => {
    beforeTx = () => void (task.workflowStatus = 'in_progress');
    expect(await settle.settleCiRepairRounds()).toEqual([]);
    expect(causes()).not.toContain('ci_repair_settled');
    expect(items[0].status).toBe('queued');
  });

  test('the PR head moved between the reads and the write → nothing written', async () => {
    prHeads = [A, A, 'c'.repeat(40)];
    expect(await settle.settleCiRepairRounds()).toEqual([]);
    settledNothing();
  });

  test('an implementer is running → not settled', async () => {
    runningAgents = 1;
    expect(await settle.settleCiRepairRounds()).toEqual([]);
    settledNothing();
  });

  test('a fix pushed after the verified head invalidates it', async () => {
    add('ci_repair_fix_pushed', 'in_progress', { pushedSha: A });
    expect(await settle.settleCiRepairRounds()).toEqual([]);
    settledNothing();
  });

  test('R1 a verify_repair recorded after the pass in the same instant → not settled', async () => {
    const pass = rows.find((r) => r.cause === 'verify_passed_awaiting_ci')!;
    add('verify_repair');
    rows[rows.length - 1].createdAt = new Date(pass.createdAt);
    await tick();
    settledNothing();
    expect(mergePullRequest).not.toHaveBeenCalled();
    expect(JSON.parse(logs[0].metadata).reason).toBe('records_invalidated:verify_repair');
  });

  test('no verified record at all → not settled; the auto-commit fallback is used when present', async () => {
    rows = rows.filter((r) => r.cause !== 'verify_passed_awaiting_ci');
    expect(await settle.settleCiRepairRounds()).toEqual([]);
    settledNothing();
    logs.push({
      taskId: TASK,
      action: 'auto_commit_created',
      metadata: JSON.stringify({ hash: V }),
      createdAt: new Date(1_800_000_000_000),
    });
    settle.__resetSettleCooldowns();
    expect(await settle.settleCiRepairRounds()).toEqual([TASK]);
    expect(settledMeta().verifiedHeadSource).toBe('auto_commit');
  });

  test('a second pass after the settle does nothing (round closed)', async () => {
    expect(await settle.settleCiRepairRounds()).toEqual([TASK]);
    settle.__resetSettleCooldowns();
    expect(await settle.settleCiRepairRounds()).toEqual([]);
    expect(causes().filter((c) => c === 'ci_repair_settled')).toHaveLength(1);
  });

  test('blocked and excluded tasks are left alone', async () => {
    task.status = 'blocked';
    expect(await settle.settleCiRepairRounds()).toEqual([]);
    task.status = 'in-progress';
    task.autoRunExcluded = true;
    settle.__resetSettleCooldowns();
    expect(await settle.settleCiRepairRounds()).toEqual([]);
    expect(causes()).not.toContain('ci_repair_settled');
  });
});
