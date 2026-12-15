/**
 * recovery.test-support
 *
 * The fake GitHub world shared by the outage recovery tests: the watcher harness, runs that change
 * state as gh would, and helpers to add a PR and tick at a given minute. Contains no test cases.
 */
import { mock } from 'bun:test';
import {
  fx,
  spies,
  installWatcherHarness,
  resetHarness,
  statusWith,
  probeOf,
  run,
} from './watcher-harness';
import type { RunInfo, StatusSummary } from '../classify';
import type { EmptyCommitResult } from '../sources';

installWatcherHarness();
// The snapshot is its own gh call; these fakes answer gh by command, so it is answered 'unknown' here.
mock.module('../../auto-merge/pr-snapshot', () => ({
  readPrSnapshot: async () => null,
  snapshotFromJson: () => null,
}));

export const MIN = 60_000;
export const T0 = Date.parse('2026-12-03T00:00:00Z');
export const at = (m: number) => new Date(T0 + m * MIN).toISOString();
export const OUTAGE = statusWith({ Actions: 'major_outage' });

export interface FakePr {
  headSha: string;
  mergeState: string;
  runs: RunInfo[];
  nextConclusion: string;
  emptyCommit?: EmptyCommitResult;
  keepEmpty?: boolean;
}

/** Mutable world the tests read and steer; one object so test files can share it. */
export const w = {
  watcher: null as unknown as { tick: () => Promise<void> },
  gate: null as unknown as typeof import('../gate'),
  state: null as unknown as typeof import('../state'),
  clock: T0,
  status: null as StatusSummary | null,
  prs: new Map<number, FakePr>(),
  calls: [] as string[],
  rerunRejects: 0,
  probeFails: false,
  nextRunId: 900,
};

function findRun(id: number): RunInfo | undefined {
  for (const p of w.prs.values()) {
    const r = p.runs.find((x) => x.databaseId === id);
    if (r) return r;
  }
  return undefined;
}

function freshHead(pr: FakePr, sha: string): void {
  pr.headSha = sha;
  pr.runs = [run(w.nextRunId++, { createdAt: new Date(w.clock).toISOString() })];
}

/** Load the watcher, gate and state modules once the harness mocks exist. */
export async function loadRecoveryModules(): Promise<void> {
  w.watcher = (await import('../../auto-merge-watcher')).AutoMergeWatcher.getInstance();
  w.gate = await import('../gate');
  w.state = await import('../state');
}

/** Reset the fake GitHub world and the harness before each test. */
export function resetRecoveryWorld(): void {
  resetHarness();
  w.state._resetGithubOutageStateForTests();
  w.clock = T0;
  w.status = OUTAGE;
  w.prs = new Map();
  w.calls = [];
  w.rerunRejects = 0;
  w.probeFails = false;
  spies.handleCiFailure.mockImplementation(async () => {
    w.calls.push('handleCiFailure');
  });
  spies.handleGreenPr.mockImplementation(async () => {
    w.calls.push('handleGreenPr');
    return 'completed';
  });
  w.gate._setGithubOutageDepsForTests({
    now: () => w.clock,
    fetchStatus: async () => w.status,
    probePr: async (_cwd, n) => {
      const p = w.prs.get(n);
      if (!p || w.probeFails) return null;
      return probeOf({
        headSha: p.headSha,
        mergeStateStatus: p.mergeState,
        requiredRuns: { 'test-lint.yml': p.runs.map((r) => ({ ...r })) },
        anyRunCount: p.runs.length,
      });
    },
    rerun: async (_cwd, id) => {
      w.calls.push(`rerun:${id}`);
      const r = findRun(id);
      if (w.rerunRejects > 0 || !r || r.status !== 'completed') {
        w.rerunRejects = Math.max(0, w.rerunRejects - 1);
        return false;
      }
      const owner = [...w.prs.values()].find((p) => p.runs.includes(r));
      Object.assign(r, {
        attempt: (r.attempt ?? 1) + 1,
        conclusion: owner?.nextConclusion ?? 'success',
      });
      return true;
    },
    cancel: async (_cwd, id) => {
      w.calls.push(`cancel:${id}`);
      const r = findRun(id);
      if (r) Object.assign(r, { status: 'completed', conclusion: 'cancelled' });
      return true;
    },
    updateBranch: async (_cwd, n) => {
      w.calls.push(`updateBranch:${n}`);
      freshHead(w.prs.get(n)!, 'sha-updated');
      return true;
    },
    createEmptyCommit: async (_cwd, ref, parent, message) => {
      w.calls.push(`emptyCommit:${ref}:${parent}:${message}`);
      const p = [...w.prs.values()].find((x) => x.headSha === parent)!;
      if (p.emptyCommit) return p.emptyCommit;
      freshHead(p, 'sha-empty');
      if (p.keepEmpty) {
        p.headSha = `${parent}-next`;
        p.runs = [];
      }
      return { ok: true, sha: 'sha-empty' };
    },
  });
}

/** Register a PR (and its task) in the fake world. */
export function addPr(taskId: number, prNumber: number, pr: Partial<FakePr>): FakePr {
  const full: FakePr = {
    headSha: 'sha1',
    mergeState: 'BLOCKED',
    runs: [],
    nextConclusion: 'success',
    ...pr,
  };
  w.prs.set(prNumber, full);
  fx.tasks.push({ taskId, prNumber });
  return full;
}

/** Mirror the fake runs into the watcher's check verdict, then tick at minute m. */
export async function tickAt(m: number, opts: { keepChecks?: boolean } = {}): Promise<void> {
  w.clock = T0 + m * MIN;
  if (!opts.keepChecks) {
    for (const [n, p] of w.prs) {
      const r = p.runs[0];
      fx.checks.set(
        n,
        !r || r.status !== 'completed'
          ? 'pending'
          : ['success', 'skipped'].includes(r.conclusion ?? '')
            ? 'pass'
            : 'fail',
      );
    }
  }
  await w.watcher.tick();
}

/** Outage over ticks 0 and 10, then two operational ticks at 60 and 61 (recovery). */
export async function outageThenRecover(): Promise<void> {
  await tickAt(0);
  await tickAt(10);
  w.status = statusWith();
  await tickAt(60);
  await tickAt(61);
}
