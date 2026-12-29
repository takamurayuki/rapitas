/**
 * review-hold.routes.override-wiring テスト
 *
 * Task 1845: an HTTP override reaches the real resolve → publication → verifier
 * wait → completion check chain. Only the database, git, the timeline and
 * commit/PR are doubled.
 */
import { afterAll, beforeEach, expect, mock, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setModelOverridesDirForTest } from '../../services/ai/model-tier-table/model-overrides-store';

// NOTE: The verifier-eligibility check reads the operator's model overrides; an empty directory
// keeps this wiring test independent of what the machine running it has configured (task 2311).
const overridesDir = mkdtempSync(join(tmpdir(), 'override-wiring-'));
setModelOverridesDirForTest(overridesDir);
afterAll(() => {
  setModelOverridesDirForTest(null);
  rmSync(overridesDir, { recursive: true, force: true });
});

const noop = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../config/logger', () => ({ createLogger: () => noop, logger: noop }));

type Row = Record<string, unknown>;
let task: Row = {};
let transitions: Array<{ id: number; cause: string; metadata: unknown }> = [];
const append = (cause: string, metadata: unknown = {}) =>
  transitions.push({ id: transitions.length + 1, cause, metadata });
let run = { modelName: null as string | null, status: 'running' };
/** Whether the publication mark existed at the write that released the hold. */
let markedAtRelease: boolean | null = null;
/** Delays the next verifier-run read, i.e. an inquiry already under way. */
let delayedRead: Promise<void> | null = null;

type Unresolved = { none: { cause: string; id: { gt: number } } };
const prisma = {
  $transaction: async (run: (tx: unknown) => unknown) => run(prisma),
  task: {
    findUnique: async () => ({ ...task }),
    updateMany: async ({
      where,
      data,
    }: {
      where: { workflowTransitions?: Unresolved };
      data: Row;
    }) => {
      const none = where.workflowTransitions?.none;
      if (none && transitions.some((t) => t.cause === none.cause && t.id > none.id.gt)) {
        return { count: 0 };
      }
      if (data.haltReason === null && markedAtRelease === null) {
        markedAtRelease = claims.readOverridePublishClaim(5) !== null;
      }
      Object.assign(task, data);
      return { count: 1 };
    },
  },
  agentSession: { findFirst: async () => ({ worktreePath: '/wt/5' }) },
  agentExecution: {
    findFirst: async () => {
      const delay = delayedRead;
      delayedRead = null;
      await delay;
      return { ...run, session: { mode: 'workflow-verifier' } };
    },
    findMany: async () => [{ modelName: 'claude-sonnet-5-5' }],
  },
  workflowTransition: {
    findFirst: async ({ where }: { where: { cause?: string | { in: string[] } } }) => {
      const { cause } = where;
      const wanted = typeof cause === 'string' ? [cause] : (cause?.in ?? []);
      return [...transitions].reverse().find((t) => wanted.includes(t.cause)) ?? null;
    },
    findMany: async () => [],
    create: async ({ data }: { data: { cause: string; metadata: string } }) =>
      append(data.cause, JSON.parse(data.metadata)),
  },
};
mock.module('../../config/database', () => ({ prisma }));
mock.module('../../services/workflow/transition-recorder', () => ({
  recordTransition: async (t: { cause: string; metadata?: unknown }) => {
    append(t.cause, t.metadata);
  },
}));
mock.module('../../services/memory/timeline', () => ({ appendEvent: async () => {} }));
mock.module('../../services/workflow/workflow-file-utils', () => ({
  readWorkflowFile: async () => '# verify',
}));
mock.module('../../services/workflow/verify-jury-completion', () => ({
  readVerifySha256: async () => 'sha-5',
  recordJuryGateCompletion: async () => {},
}));
mock.module('../../services/agents/verification/review-diff-fingerprint', () => ({
  currentDiffFingerprint: async () => 'fp-5',
}));
mock.module('../../services/workflow/publish/workflow-auto-commit-binding', () => ({
  resolvePublishWorktree: async () => '/wt/5',
  publishBindingDrift: async () => null,
  checkBindingBeforeCommit: async () => ({ drift: null, stable: 'tree-5' }),
  bindingDriftAfterCommit: async () => null,
}));
mock.module('../../services/workflow/publish/workflow-auto-commit-tree-identity', () => ({
  stagedTreeIdentity: async () => 'tree-5',
  committedTreeIdentity: async () => 'tree-5',
}));
mock.module('../../services/workflow/workflow-cli-executor-helpers', () => ({
  taskHasLinkedPr: async () => true,
}));
mock.module('../../services/workflow/required-merge-hold', () => ({
  holdForRequiredMerge: async () => true,
}));
mock.module('../../services/workflow/verify-settle-artifact-recovery', () => ({
  isAwaitingRequiredMerge: async () => false,
  isAwaitingStagedPrCompletion: async () => false,
}));
mock.module('../../services/workflow/github-outage/publish-resume', () => ({
  registerPublishResumePublisher: () => {},
  resumePublishWaits: async () => {},
  _setPublishResumeDepsForTests: () => {},
}));
// The finished-screen check on the override path is covered by review-hold-resolve.screen-result.test.ts.
mock.module('../../services/workflow/screen-mock/screen-mock-result-question', () => ({
  gateScreenMockResult: async () => 'pass',
  latestResultRow: async () => null,
}));
const performAutoCommitAndPR = mock(async (..._a: unknown[]) => ({
  requested: { autoCommit: true, autoCreatePR: true, autoMergePR: false },
  autoCommitResult: { success: true, filesChanged: 1 },
  autoPRResult: { success: true },
}));
mock.module('./workflow-auto-commit', () => ({
  performAutoCommitAndPR,
  countCommitsAhead: async () => 0,
  isNoChangeCompletion: () => false,
}));

const claims = await import('../../services/workflow/publish/override/override-publish-claim');
const inflight = await import('../../services/workflow/verify-completion-inflight');
const { default: routes } = await import('./review-hold.routes');
const { verifierConfirmedForCompletion } =
  await import('../../services/workflow/verifier-completion-check');

// The route cannot inject the wait's clock: shorten its 5s poll, and let the
// test play what happens to the verifier run while the publication sleeps.
const realSetTimeout = globalThis.setTimeout;
let polls = 0;
let onPoll: () => void = () => {};
globalThis.setTimeout = ((fn: () => void, ms?: number) => {
  if (ms !== 5_000) return realSetTimeout(fn, ms);
  return realSetTimeout(() => {
    polls += 1;
    onPoll();
    fn();
  }, 1);
}) as typeof setTimeout;
afterAll(() => {
  globalThis.setTimeout = realSetTimeout;
});

const override = () =>
  routes.handle(
    new Request('http://localhost/workflow/tasks/5/review-hold/resolve', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-rapitas-source': 'operator' },
      body: JSON.stringify({ action: 'override' }),
    }),
  );

async function publicationEnded() {
  for (let i = 0; i < 200 && inflight.hasVerifyCompletionInFlight(5); i += 1) {
    await new Promise((r) => realSetTimeout(r, 5));
  }
  expect(inflight.hasVerifyCompletionInFlight(5)).toBe(false);
}

beforeEach(() => {
  task = {
    workflowStatus: 'verify_done',
    status: 'in-progress',
    haltReason: 'awaiting_review_decision',
    goals: null,
    constraints: null,
    acceptanceCriteria: '["a"]',
  };
  transitions = [];
  append('adversarial_review_awaiting_human', {
    holdReason: 'unresolved_dispute',
    detail: 'd',
    findings: [],
  });
  run = { modelName: null, status: 'running' };
  markedAtRelease = null;
  delayedRead = null;
  polls = 0;
  onPoll = () => {};
  performAutoCommitAndPR.mockClear();
  claims.resetOverridePublishClaims();
});

const ineligibleHolds = () =>
  transitions.filter(
    (t) =>
      t.cause === 'adversarial_review_awaiting_human' &&
      (t.metadata as Row).holdReason === 'ineligible_verifier',
  );

test('HTTP の上書きは印を立ててから保留を解き、実行の終了を待って公開する', async () => {
  onPoll = () => {
    expect(performAutoCommitAndPR).not.toHaveBeenCalled();
    if (polls === 2) run = { modelName: 'claude-opus-5-5', status: 'completed' };
  };
  const res = await override();
  expect(await res.json()).toMatchObject({ success: true, outcome: 'publishing' });
  await publicationEnded();
  expect(markedAtRelease).toBe(true);
  expect(polls).toBe(2);
  expect(performAutoCommitAndPR).toHaveBeenCalledTimes(1);
  expect(ineligibleHolds()).toHaveLength(0);
  expect(transitions.map((t) => t.cause)).toContain('review_override_verifier_wait_started');
});

test('HTTP の上書きでも、終了後にモデルが空なら検証役で保留する', async () => {
  onPoll = () => {
    run = { modelName: null, status: 'completed' };
  };
  await override();
  await publicationEnded();
  expect(performAutoCommitAndPR).not.toHaveBeenCalled();
  expect(ineligibleHolds()).toHaveLength(1);
});

/** An inquiry that passed the hold check before the jury held the task. */
async function inquiryUnderWay() {
  const held = task.haltReason;
  task.haltReason = null;
  let answer: () => void = () => {};
  delayedRead = new Promise<void>((r) => (answer = r));
  const inquiry = verifierConfirmedForCompletion(5, 'merge_watcher');
  await new Promise((r) => realSetTimeout(r, 20));
  expect(delayedRead).toBeNull();
  task.haltReason = held;
  return { inquiry, answer };
}

test('照会の開始 → HTTP の上書き → 待ちの間の応答でも、保留を書かずに公開する', async () => {
  const { inquiry, answer } = await inquiryUnderWay();
  let answered: boolean | null = null;
  void inquiry.then((r) => (answered = r));
  onPoll = () => {
    answer();
    if (answered !== null) run = { modelName: 'claude-opus-5-5', status: 'completed' };
  };
  await override();
  await publicationEnded();
  expect(await inquiry).toBe(false);
  expect(ineligibleHolds()).toHaveLength(0);
  expect(performAutoCommitAndPR).toHaveBeenCalledTimes(1);
});

test('照会の開始 → HTTP の上書き → 公開の終了後の応答でも、保留を書かない', async () => {
  const { inquiry, answer } = await inquiryUnderWay();
  onPoll = () => {
    run = { modelName: 'claude-opus-5-5', status: 'completed' };
  };
  await override();
  await publicationEnded();
  // The late answer still carries the live, unreported run it was asked about.
  run = { modelName: null, status: 'running' };
  answer();
  expect(await inquiry).toBe(false);
  expect(ineligibleHolds()).toHaveLength(0);
});
