/**
 * task-retry-handler conflict re-entry tests (task 1897)
 *
 * Drives retryTask with the history of task 1581 (publish stopped on a base-sync
 * conflict, then retried) against a real git repository, and reads back which
 * role the resulting workflowStatus dispatches. The new modules are not imported
 * here, so the same file fails on the old handler for the right reason.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import {
  cleanupRepos,
  fixture,
  T,
} from '../../services/workflow/conflict-resolution/resolve-strategies.git-helpers';

type Row = { cause: string; metadata: string | null };

let task: { status: string; workflowStatus: string | null };
/** Transition rows, newest first (the order the query asks for). */
let rows: Row[] = [];
let worktreePath: string | null = null;

const mockTaskUpdate = mock((args: { data: { workflowStatus?: string } }) => {
  if (args.data.workflowStatus) task.workflowStatus = args.data.workflowStatus;
  return Promise.resolve({ id: 1581, status: 'todo' });
});

mock.module('../../config/database', () => ({
  prisma: {
    task: { findUnique: () => Promise.resolve({ ...task }), update: mockTaskUpdate },
    activityLog: { create: () => Promise.resolve({}) },
    notification: { updateMany: () => Promise.resolve({ count: 0 }) },
    workflowTransition: { findMany: () => Promise.resolve(rows) },
    agentSession: { findFirst: () => Promise.resolve({ worktreePath }) },
  },
  ensureDatabaseConnection: async () => {},
}));

mock.module('../../services/workflow/verify-self-repair', () => ({
  resolveImplementEntryStatus: () => Promise.resolve('plan_approved'),
}));

const recorded: Array<{ toStatus: string; metadata?: Record<string, unknown> }> = [];
mock.module('../../services/workflow/transition-recorder', () => ({
  recordTransition: (input: (typeof recorded)[number]) => {
    recorded.push(input);
    return Promise.resolve();
  },
}));

mock.module('../../services/workflow/requirement-review-claim', () => ({
  recordRequirementReviewRetryRequest: () => Promise.resolve('created'),
}));

const { retryTask } = await import('./task-retry-handler');
const { buildRoleByStatus } = await import('../../services/workflow/workflow-mode-config');

const roleFor = (status: string | null) =>
  buildRoleByStatus({
    mode: 'standard',
    includePlan: true,
    autoVerify: false,
    complexityMin: 0,
    complexityMax: 100,
    isEnabled: true,
  })[status ?? 'draft'];

/** A task branch whose merge of origin/develop conflicts on shared.ts. */
function conflictRepo() {
  const f = fixture();
  f.base({ 'shared.ts': 'export const v = 0;\n' });
  f.upstream(() => f.write('shared.ts', 'export const v = 1;\n'));
  f.task(() => f.write('shared.ts', 'export const v = 2;\n'));
  f.g('branch', 'develop', 'up');
  f.g('remote', 'add', 'origin', f.root);
  return f;
}

const conflictRecord = {
  version: 1,
  baseBranch: 'develop',
  files: [{ path: 'shared.ts', type: 'both_modified' }],
  types: ['both_modified'],
  nextEntry: 'resolve_conflicts_first',
};

const row = (cause: string, metadata: unknown): Row => ({
  cause,
  metadata: typeof metadata === 'string' ? metadata : JSON.stringify(metadata),
});

/** Task 1581: the conflict stop, followed by its escalation notice. */
const history1581 = (record: unknown = conflictRecord): Row[] => [
  row('blocked_escalated', { reason: 'verify_pr_not_created' }),
  row('verify_pr_not_created', { taskStatusTo: 'blocked', conflictRecord: record }),
];

async function retryFrom(workflowStatus: string | null) {
  task = { status: 'blocked', workflowStatus };
  recorded.length = 0;
  await retryTask(1581, () => {}, 'request-1581');
  return {
    status: task.workflowStatus,
    role: roleFor(task.workflowStatus),
    reentry: recorded[0]?.metadata?.conflictReentry,
  };
}

afterAll(cleanupRepos);

beforeEach(() => {
  rows = history1581();
  worktreePath = null;
});

describe('retryTask after a base-sync conflict stop', () => {
  test(
    '1581: conflict stop at in_progress resumes with the implementer',
    async () => {
      worktreePath = conflictRepo().root;

      const result = await retryFrom('in_progress');

      expect(result.role).toBe('implementer');
      expect(result.status).toBe('plan_approved');
      expect(result.reentry).toEqual({ baseBranch: 'develop', files: ['shared.ts'] });
      expect(recorded[0]?.metadata?.from).toBe('blocked');
    },
    T,
  );

  test(
    'merged branch keeps the existing resume stage',
    async () => {
      const f = conflictRepo();
      worktreePath = f.root;
      // Control: the same history does re-enter while the branch still conflicts.
      expect((await retryFrom('in_progress')).role).toBe('implementer');
      f.merge();
      f.write('shared.ts', 'export const v = 3;\n');
      f.g('add', '-A');
      f.g('commit', '-q', '--no-edit');

      const inProgress = await retryFrom('in_progress');
      const verifyDone = await retryFrom('verify_done');

      expect([inProgress.role, inProgress.reentry]).toEqual(['verifier', undefined]);
      expect([verifyDone.role, verifyDone.reentry]).toEqual(['implementer', undefined]);
    },
    T,
  );

  test(
    'a newer non-conflict stop keeps the existing resume stage',
    async () => {
      worktreePath = conflictRepo().root;
      expect((await retryFrom('in_progress')).role).toBe('implementer');
      rows = [row('hang_backstop', { taskStatusTo: 'blocked' }), ...history1581()];

      const result = await retryFrom('in_progress');

      expect([result.role, result.reentry]).toEqual(['verifier', undefined]);
    },
    T,
  );

  test(
    'a broken conflict record keeps the existing resume stage',
    async () => {
      worktreePath = conflictRepo().root;
      expect((await retryFrom('in_progress')).role).toBe('implementer');

      const broken = [
        history1581({ ...conflictRecord, files: 'shared.ts' }),
        [row('verify_pr_not_created', '{"taskStatusTo":"blocked",'), ...history1581()],
      ];
      for (const history of broken) {
        rows = history;
        const result = await retryFrom('in_progress');
        expect([result.role, result.reentry]).toEqual(['verifier', undefined]);
      }
    },
    T,
  );

  test(
    'never skips ahead of plan approval',
    async () => {
      worktreePath = conflictRepo().root;
      // Same stage as the implementer entry: nothing moves, the files are recorded.
      const approved = await retryFrom('plan_approved');
      expect([approved.status, approved.reentry]).toEqual([
        'plan_approved',
        { baseBranch: 'develop', files: ['shared.ts'] },
      ]);

      for (const status of ['draft', 'plan_created', 'research_done', null]) {
        const result = await retryFrom(status);
        expect([result.status, result.reentry]).toEqual([status, undefined]);
      }
    },
    T,
  );
});
