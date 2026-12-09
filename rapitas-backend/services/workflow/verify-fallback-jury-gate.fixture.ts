/**
 * verify-fallback-jury-gate.test
 *
 * A harvested verify.md (the agent never PUT it, so the HTTP save pipeline
 * and its jury never ran) must pass the same jury before the epilogue commits
 * and opens a PR, and a FAIL must be handled like the HTTP path handles it.
 */
import { mock, beforeEach } from 'bun:test';

const taskFindUnique = mock(
  async (_a: unknown): Promise<{ title: string; githubPrId: number | null } | null> => ({
    title: 'Add feature',
    githubPrId: null,
  }),
);
// verify.md's stored sha256 — the artifact version the gate judges.
// verifyContent / versions: the current text and the archived versions (WorkflowFileVersion).
const state: {
  verifySha: string;
  currentFp: string | null;
  timeline: Ev[];
  verifyContent: string;
  versions: { sha256: string; content: string }[];
} = {
  verifySha: 'sha-v1',
  currentFp: 'fp-A',
  timeline: [],
  verifyContent: '# verify',
  versions: [],
};
const workflowFileFindFirst = mock(
  async (_a: unknown): Promise<{ sha256: string; content: string } | null> => ({
    sha256: state.verifySha,
    content: state.verifyContent,
  }),
);
const sessionFindFirst = mock(
  async (_a: unknown): Promise<{ worktreePath: string } | null> => ({
    worktreePath: '/wt/from-session',
  }),
);
// A hold runs through the real aggregate writer: `writeBlockedTask` is its task update and the
// row it writes reaches `recordTransition` like the other rows.
const writeBlockedTask = mock(async (_a: unknown) => ({}));
const db = {
  $transaction: async (fn: (tx: unknown) => Promise<unknown>): Promise<unknown> => fn(db),
  task: {
    update: writeBlockedTask,
    findUnique: async (a: unknown) => ({
      ...(await taskFindUnique(a)),
      updatedAt: new Date(0),
      status: 'in-progress',
      workflowStatus: 'in_progress',
    }),
  },
  workflowTransition: {
    create: async ({ data }: { data: Record<string, unknown> }) =>
      recordTransition({ ...data, metadata: JSON.parse(data.metadata as string) }),
  },
  workflowFile: { findFirst: workflowFileFindFirst },
  workflowFileVersion: { findMany: async (_a: unknown) => state.versions },
  agentSession: { findFirst: sessionFindFirst },
};
// The gate reads `task.findUnique` directly too, so it keeps the unwrapped mock.
mock.module('../../config', () => ({
  prisma: { ...db, task: { ...db.task, findUnique: taskFindUnique } },
}));
mock.module('../../config/database', () => ({ prisma: db }));
mock.module('../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));

// In-memory state.timeline: the completion records are real appendEvent/queryEvents
// round trips through verify-jury-completion.ts (newest first, like the DB).
type Ev = { eventType: string; correlationId?: string; payload: Record<string, unknown> };
const appendEvent = mock(async (e: Ev) => {
  state.timeline.unshift(e);
  return { id: state.timeline.length };
});
const queryEvents = mock(
  async (o: { eventType?: string; correlationId?: string; limit?: number }) => {
    const events = state.timeline
      .filter(
        (e) =>
          (!o.eventType || e.eventType === o.eventType) &&
          (!o.correlationId || e.correlationId === o.correlationId),
      )
      .slice(0, o.limit ?? 50);
    return { events, total: events.length };
  },
);
mock.module('../memory/timeline', () => ({ queryEvents, appendEvent }));

// The worktree's current diff fingerprint.
mock.module('../agents/verification/review-diff-fingerprint', () => ({
  currentDiffFingerprint: mock(async () => state.currentFp),
  fingerprintDiff: () => state.currentFp,
}));

type Review = {
  verdict: string;
  severity: number;
  reasons: string[];
  findings?: unknown[];
  diffFingerprint?: string | null;
  followUp?: unknown;
  unknownReason?: string;
  unavailableRisk?: unknown;
};
const review = mock(
  async (_p: unknown): Promise<Review> => ({
    verdict: 'pass',
    severity: 0,
    reasons: [],
    diffFingerprint: state.currentFp,
  }),
);
mock.module('../agents/verification/adversarial-diff-review', () => ({
  reviewDiffAdversarially: review,
}));

const repair = mock(
  async (
    ..._a: unknown[]
  ): Promise<{
    bounced: boolean;
    newStatus?: string;
    stale?: boolean;
    cutoffRecorded?: boolean;
  }> => ({
    bounced: true,
    newStatus: 'plan_approved',
  }),
);
mock.module('./verify-self-repair', () => ({ attemptVerifyRepair: repair }));

const recordTransition = mock(async (_t: unknown) => {});
mock.module('./transition-recorder', () => ({ recordTransition }));
const markFailed = mock(async () => {});
mock.module('./publish/mark-latest-execution-failed', () => ({
  markLatestExecutionFailed: markFailed,
}));
const holdForHumanReview = mock(async (_p: Record<string, unknown>): Promise<string> => 'held');
mock.module('./review-hold', () => ({ holdFromReview: holdForHumanReview }));

// The DB jury lock (design 4.5.1) is covered on real SQLite in
// jury-review-run.test.ts; here it is granted and nothing drifts.
const { fakeJuryRunModule, fakeJuryRunState, EMPTY_CRITERIA_REVISION } =
  await import('./jury-review-run.test-helpers');
const juryRun = fakeJuryRunState(() => state.verifySha);
mock.module('./jury-review-run', () => fakeJuryRunModule(juryRun));

const { runFallbackJuryGate } = await import('./verify-fallback-jury-gate');
const { withTaskJuryGate, recordJuryGateCompletion, JURY_GATE_COMPLETED_EVENT } =
  await import('./verify-jury-completion');

const completions = () =>
  state.timeline.filter((e) => e.eventType === JURY_GATE_COMPLETED_EVENT).map((e) => e.payload);

const params = (over: Record<string, unknown> = {}) => ({
  taskId: 9,
  currentWfStatus: 'in_progress',
  verifyContent: '# verify',
  worktreePath: '/wt' as string | null,
  actor: 'verifier' as const,
  sessionId: 3,
  ...over,
});

beforeEach(() => {
  taskFindUnique.mockReset().mockResolvedValue({ title: 'Add feature', githubPrId: null });
  state.verifySha = 'sha-v1';
  state.currentFp = 'fp-A';
  state.timeline = [];
  state.verifyContent = '# verify';
  state.versions = [];
  workflowFileFindFirst.mockClear();
  review.mockReset().mockImplementation(async () => ({
    verdict: 'pass',
    severity: 0,
    reasons: [],
    diffFingerprint: state.currentFp,
  }));
  repair.mockReset().mockResolvedValue({ bounced: true, newStatus: 'plan_approved' });
  recordTransition.mockClear();
  writeBlockedTask.mockClear();
  markFailed.mockClear();
  holdForHumanReview.mockReset().mockResolvedValue('held');
});

export {
  state,
  taskFindUnique,
  sessionFindFirst,
  review,
  repair,
  recordTransition,
  writeBlockedTask,
  markFailed,
  holdForHumanReview,
  juryRun,
  runFallbackJuryGate,
  withTaskJuryGate,
  recordJuryGateCompletion,
  JURY_GATE_COMPLETED_EVENT,
  EMPTY_CRITERIA_REVISION,
  completions,
  params,
};
export type { Review };
