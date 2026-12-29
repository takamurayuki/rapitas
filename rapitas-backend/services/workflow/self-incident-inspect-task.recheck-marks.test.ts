/**
 * self-incident-inspect-task.recheck-marks.test
 *
 * task 2206: 起票の本番入口 inspectTask が、parallel_recheck_pending の印だけの窓から
 * repeat-loop を起票しないこと、隣の cause の本物のループは起票し続けることを検証する。
 */
import { describe, it, expect, mock } from 'bun:test';
import type { GatheredTaskState } from './self-incident-evidence';
import type { CandidateTask } from './self-incident-file-finding';

const NOW = 1_000_000_000_000;
const STALE_MS = NOW - 10 * 60_000;

let state = {
  taskId: 1153,
  title: 'orphan',
  taskUpdatedAtMs: STALE_MS,
  timeline: [],
  latestTransitionAtMs: STALE_MS,
  latestTransitionCause: 'reconciler_requeue',
  windowedCauses: [] as unknown[],
  latestSessionId: null,
  latestSessionStatus: null,
  latestSessionUpdatedAtMs: null,
  latestExecutionId: null,
  latestExecutionStatus: null,
  hasLiveExecution: false,
  hasAnyExecution: true,
  hasActiveQueueItem: false,
  latestBlockedEscalationAtMs: null,
} as unknown as GatheredTaskState;

const fileFindingMock = mock(async (_args: { signature: string }) => true);

mock.module('./self-incident-evidence', () => ({
  gatherTaskState: async () => state,
}));
mock.module('./self-incident-file-finding', () => ({ fileFinding: fileFindingMock }));
mock.module('./supervisor-incident-inspect', () => ({
  inspectSupervisorSignatures: async () => 0,
}));

let lastDispatch: string | null = 'slot_busy';
mock.module('./blocked-retry-dispatch', () => ({
  readLastRetryDispatch: async () => lastDispatch,
  // Every export is mirrored: bun's mock.module is process-global and a partial
  // mock makes importers of the other names fail to load.
  ensureRetryDispatch: async () => 'error',
  resetBlockedTaskForRetry: async () => 'error',
}));
mock.module('../../config/database', () => ({ prisma: {} }));

const { inspectTask } = await import('./self-incident-inspect-task');

const baseTask: CandidateTask = {
  id: 1153,
  title: 'orphan',
  status: 'todo',
  workflowStatus: 'in_progress',
  updatedAt: new Date(STALE_MS),
  themeId: 1,
  workflowDisabled: false,
};

const mark = (agoMs: number, cause: string) => ({
  cause,
  createdAtMs: NOW - agoMs,
  actor: 'system',
});

async function loopSignatures(causes: unknown[]): Promise<string[]> {
  state = { ...state, windowedCauses: causes } as unknown as GatheredTaskState;
  fileFindingMock.mockClear();
  await inspectTask(baseTask, NOW, new Set(), new Set(), false, 3, new Map(), new Set());
  return fileFindingMock.mock.calls
    .map((c) => c[0].signature)
    .filter((s) => s.startsWith('repeat-loop:'));
}

describe('inspectTask repeat-loop wiring (task 2206)', () => {
  it('inspectTask files no repeat-loop finding for parallel_recheck_pending marks', async () => {
    const marks = [1, 2, 3, 4].map((i) => mark(i * 60_000, 'parallel_recheck_pending'));
    expect(await loopSignatures(marks)).toEqual([]);
  });

  it('still files repeat-loop for theme_slot_parked next to marks', async () => {
    const rows = [
      mark(5 * 60_000, 'parallel_recheck_pending'),
      ...[1, 2, 3].map((i) => mark(i * 60_000, 'theme_slot_parked')),
    ];
    expect(await loopSignatures(rows)).toEqual(['repeat-loop:theme_slot_parked']);
  });
});
