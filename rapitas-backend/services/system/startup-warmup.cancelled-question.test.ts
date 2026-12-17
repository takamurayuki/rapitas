/**
 * startup-warmup.cancelled-question.test
 *
 * Drives the real boot entry (server-main → startWarmupUnlessRecovering) and checks that its
 * `startup-backfills` row repairs cancelled tasks left on awaiting_question (task 1928).
 * Every other warm-up step is stubbed; startup-warmup, startup-backfills and the repair are real.
 */
import { afterEach, describe, expect, mock, test } from 'bun:test';
import { fakeQuestionDb } from '../task/cancelled-question-fake-db.test-support';

const tasks = [
  { id: 1, status: 'cancelled', workflowStatus: 'awaiting_question' },
  { id: 2, status: 'todo', workflowStatus: 'awaiting_question' },
];
const { db, files } = fakeQuestionDb(tasks, [1, 2]);
const noopLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
const noop = async () => {};
const stub = (names: string[]) => Object.fromEntries(names.map((n) => [n, noop]));

mock.module('../../config/logger', () => ({
  getBackendLogFilePath: () => '/tmp/backend.log',
  logger: noopLogger,
  createLogger: () => noopLogger,
}));
mock.module('../../config/database', () => ({ prisma: db }));
// Steps around the one under test.
mock.module('./startup-after-ready', () => stub(['completeWarmupThenSweep']));
mock.module('../core/orchestrator-instance', () => ({ workerManager: { initialize: noop } }));
mock.module('../workflow/ai-orchestra', () => ({
  AIOrchestra: { getInstance: () => ({ recoverOnStartup: noop }) },
}));
mock.module('../workflow/auto-merge-watcher', () => ({
  AutoMergeWatcher: { getInstance: () => ({ start: noop }) },
}));
mock.module('../workflow/workflow-legacy-migrator', () => stub(['migrateLegacyWorkflowFiles']));
mock.module('../workflow/workflow-reconciler', () => stub(['startWorkflowReconciler']));
mock.module('../../src/services/behavior-scheduler', () => ({
  BehaviorScheduler: { start: noop },
}));
mock.module('../memory', () => stub(['initializeMemorySystem']));
mock.module('../supervision', () => stub(['startSupervisionHeartbeatScheduler']));
mock.module('../supervision/decision-inbox-service', () => stub(['startDecisionInboxScheduler']));
mock.module('../supervision/shadow/shadow-scheduler', () => stub(['startShadowAnswerScheduler']));
mock.module('../agents/worker-health/worker-health-alert-service', () =>
  stub(['startWorkerHealthAlertScheduler']),
);
mock.module('../scheduling/auto-restart-merged-code', () =>
  stub(['startAutoRestartMergedCodeScheduler']),
);
mock.module('../scheduling/backlog-scheduler', () => stub(['startBacklogScheduler']));
mock.module('../scheduling/decision-trace-consistency-scheduler', () =>
  stub(['startDecisionTraceConsistencyScheduler']),
);
mock.module('../scheduling/i18n-integrity-scheduler', () => stub(['startI18nIntegrityScheduler']));
mock.module('../scheduling/issue-task-scheduler', () => stub(['startIssueTaskScheduler']));
mock.module('../scheduling/worktree-cleanup-scheduler', () =>
  stub(['startWorktreeCleanupScheduler']),
);
mock.module('./backup-scheduler', () => stub(['startBackupScheduler']));
mock.module('./cpu-usage-monitor', () => stub(['startCpuUsageMonitorIfEnabled']));
mock.module('./event-loop-lag-watchdog', () => ({ startEventLoopLagWatchdog: () => {} }));
mock.module('./resource-telemetry', () => stub(['startResourceTelemetryIfEnabled']));
mock.module('../workflow/workflow-queue', () => ({
  WorkflowQueueService: { getInstance: () => ({ getMaxConcurrency: () => 1 }) },
}));
mock.module('../communication/home-state/home-state-watcher', () =>
  stub(['startHomeStateWatcher']),
);
mock.module('../assistant/preferences/preference-scheduler', () =>
  stub(['startPreferenceCandidateScheduler']),
);
mock.module('../notes/jobs/notes-jobs', () => ({ startNotesJobs: () => {} }));
mock.module('../agents/verification/runtime-smoke/worktree-server-registry', () =>
  stub(['recoverRuntimeServerRegistry']),
);
// Siblings of the step under test.
mock.module('../workflow/workflow-db-backfill', () => ({
  backfillWorkflowFilesToDatabase: async () => 0,
}));
mock.module('./rapi-profile-backfill', () => ({ backfillRapiProfileToDatabase: async () => 0 }));
mock.module('./label-category-backfill', () => ({ backfillLabelCategories: async () => 0 }));
mock.module('../agents/session-cost-recovery', () => ({
  recoverSessionTotalsOnBoot: async () => 0,
}));

const { startWarmupUnlessRecovering } = await import('./startup-warmup');

const saved = process.env.RAPITAS_TASK901_MAINTENANCE;
afterEach(() => {
  if (saved === undefined) delete process.env.RAPITAS_TASK901_MAINTENANCE;
  else process.env.RAPITAS_TASK901_MAINTENANCE = saved;
});

/** Poll a state instead of sleeping a fixed time: the warm-up is fire-and-forget. */
async function waitFor(done: () => boolean, ms = 5000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (done()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return done();
}

describe('startWarmupUnlessRecovering', () => {
  test('startWarmupUnlessRecovering does not repair in recovery mode', async () => {
    process.env.RAPITAS_TASK901_MAINTENANCE = 'api';
    startWarmupUnlessRecovering();
    expect(await waitFor(() => tasks[0].workflowStatus === null, 700)).toBe(false);
    expect(tasks[0].workflowStatus).toBe('awaiting_question');
  });

  test('startWarmupUnlessRecovering repairs a cancelled row that still shows awaiting_question', async () => {
    delete process.env.RAPITAS_TASK901_MAINTENANCE;
    startWarmupUnlessRecovering();
    expect(await waitFor(() => tasks[0].workflowStatus === null)).toBe(true);
    expect(files.has('1:question')).toBe(false);
    // A question-waiting task that was not cancelled stays as it was.
    expect(tasks[1].workflowStatus).toBe('awaiting_question');
    expect(files.has('2:question')).toBe(true);
  });
});
