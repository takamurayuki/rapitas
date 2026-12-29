/**
 * process-candidate-workflows-pending.test
 *
 * Proves a PR held for required workflows (which the watcher itself dispatched) is retried on the
 * error clock instead of waiting for the 30-min full re-evaluation, and that every pre-merge gate
 * reason has an explicit verdict. NOT a test of the gate itself.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import type { PreMergeGateResult } from '../../auto-merge-premerge-gate';

type Reason = Extract<PreMergeGateResult, { ok: false }>['reason'];

const state = {
  gate: { ok: true } as PreMergeGateResult,
  pending: 'waiting' as string,
  greenCalls: 0,
};

mock.module('../../../../config/database', () => ({ prisma: {} }));
mock.module('../../../../config/logger', () => ({
  createLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
}));
mock.module('../../auto-merge-ci-failure', () => ({ handleCiFailure: async () => {} }));
mock.module('../../auto-merge-cancelled-checks', () => ({
  splitRedChecks: () => ({ failed: [], cancelled: [] }),
  handleCancelledChecks: async () => null,
}));
mock.module('../../auto-merge-checks', () => ({
  evaluateAutoMergeChecks: () => 'pass',
  readPrChecks: async () => [],
  readMergeState: async () => 'CLEAN',
  readIsDraft: async () => false,
  ghPath: () => 'gh',
  blockingChecks: () => null,
  readPrState: async () => 'OPEN',
  updatePrBranch: async () => true,
  readHeadSha: async () => 'sha',
}));
mock.module('../../auto-merge-task-guard', () => ({ canContinueAutoMerge: async () => true }));
mock.module('../../auto-merge-premerge-gate', () => ({
  RATCHET_CHECK_NAME: 'ratchet',
  evaluatePreMergeGate: async () => state.gate,
}));
mock.module('../../../agents/orchestrator/git-operations/pr/pr-draft-ops', () => ({
  readyPullRequest: async () => true,
}));
mock.module('../../auto-merge-draft-promotion', () => ({ resolveDraftHold: async () => false }));
mock.module('../../auto-merge-head-watch', () => ({
  forgetHead: () => {},
  observeHead: () => null,
  HEAD_WATCH_MAX: 200,
  resetHeadWatchForTests: () => {},
}));
mock.module('../../auto-merge-pending-timeout', () => ({
  handlePendingTimeout: async () => state.pending,
  PENDING_TIMEOUT_MS: 90 * 60 * 1000,
}));
mock.module('../../auto-merge-steps', () => ({
  handleGreenPr: async () => {
    state.greenCalls++;
    return 'hold';
  },
  handleMergeConflict: async () => false,
  mark: async () => {},
}));
mock.module('../../auto-merge-steps/hold-record', () => ({ recordAutoMergeHold: async () => {} }));
mock.module('../../code-scanning', () => ({
  collectCodeqlRepair: async () => ({ kind: 'none' }),
  CODEQL_CHECK_NAME: 'CodeQL',
}));
mock.module('../project-checks', () => ({
  isGreenButBehind: async () => false,
  judgeProjectChecks: async () => ({ kind: 'ok' }),
}));

const { processCandidate } = await import('../process-candidate');
const { runCandidate } = await import('../run-candidate');
const { resetCandidateMemo, RECHECK_MS, FULL_REEVALUATE_MS } = await import('../candidate-memo');
const { resetOriginFetchOwner } =
  await import('../../../scheduling/origin-fetch/origin-fetch-owner');
type Cand = Parameters<typeof processCandidate>[0];

const cand = {
  taskId: 7,
  taskTitle: 't',
  prNumber: 42,
  baseBranch: 'develop',
  cwd: '/repo',
  threshold: 1,
  completedAt: new Date(0),
  waitSince: null,
  mode: 'merge',
  integrationId: 3,
  repository: 'o/r',
} as unknown as Cand;

const blocking = new Set(['Lint']);
const hold = (reason: Reason): PreMergeGateResult => ({ ok: false, reason, detail: 'd' });

/** Every gate reason and the verdict it must end in; a new reason must be added here. */
const CLASSIFIED: Record<Reason, 'hold' | 'error'> = {
  workflows_pending: 'error',
  ratchet_violation: 'hold',
  gate_error: 'error',
  risk_hold: 'hold',
};

beforeEach(() => {
  state.gate = { ok: true };
  state.pending = 'waiting';
  state.greenCalls = 0;
  resetCandidateMemo();
  resetOriginFetchOwner();
});

describe('processCandidate gate reasons', () => {
  test('workflows_pending returns error', async () => {
    state.gate = hold('workflows_pending');
    expect(await processCandidate(cand, blocking)).toBe('error');
  });

  test('risk_hold stays hold', async () => {
    state.gate = hold('risk_hold');
    expect(await processCandidate(cand, blocking)).toBe('hold');
  });

  test('gate_error stays error', async () => {
    state.gate = hold('gate_error');
    expect(await processCandidate(cand, blocking)).toBe('error');
  });

  test('ratchet_violation stays hold', async () => {
    state.gate = hold('ratchet_violation');
    expect(await processCandidate(cand, blocking)).toBe('hold');
  });

  test('every gate reason is classified', async () => {
    for (const [reason, verdict] of Object.entries(CLASSIFIED) as [Reason, string][]) {
      state.gate = hold(reason);
      expect(await processCandidate(cand, blocking)).toBe(verdict);
    }
    expect(Object.keys(CLASSIFIED).sort()).toEqual(
      ['gate_error', 'ratchet_violation', 'risk_hold', 'workflows_pending'].sort(),
    );
  });

  test('pending timeout still wins over error', async () => {
    state.gate = hold('workflows_pending');
    state.pending = 'timed_out';
    expect(await processCandidate(cand, blocking)).toBe('clear');
  });
});

describe('runCandidate with the real processCandidate', () => {
  function deps(h: { t: number; calls: number }) {
    return {
      now: () => h.t,
      process: async (c: Cand, b: Set<string>) => {
        h.calls++;
        return processCandidate(c, b);
      },
      readSnapshot: async () => ({ state: 'open', fingerprint: 'fp-same' }),
      settle: async () => true,
      localKey: async () => 'local-1',
    };
  }

  test('error memo re-evaluates after RECHECK_MS', async () => {
    state.gate = hold('workflows_pending');
    const h = { t: 1_000_000, calls: 0 };
    const d = deps(h);
    await runCandidate(cand, blocking, d);
    h.t += RECHECK_MS;
    await runCandidate(cand, blocking, d);
    expect(h.calls).toBe(2); // fingerprint never changed
  });

  test('hold memo skips until full reevaluate', async () => {
    state.gate = hold('risk_hold');
    const h = { t: 1_000_000, calls: 0 };
    const d = deps(h);
    await runCandidate(cand, blocking, d);
    h.t += RECHECK_MS;
    await runCandidate(cand, blocking, d);
    expect(h.calls).toBe(1);
    h.t += FULL_REEVALUATE_MS;
    await runCandidate(cand, blocking, d);
    expect(h.calls).toBe(2);
  });
});
