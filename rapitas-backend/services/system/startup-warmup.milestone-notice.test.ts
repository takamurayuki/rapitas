/**
 * startup-warmup.milestone-notice.test
 *
 * Drives the real boot entry (server-main → startWarmupUnlessRecovering) and checks that its
 * `behavior-scheduler` step ends in a stored milestone confirmation notice (task 2220).
 * startup-warmup, BehaviorScheduler, the check and createNotification are real, on a
 * throwaway SQLite database; every other step is stubbed.
 */
import { afterAll, describe, expect, mock, test } from 'bun:test';
import { installSqliteJuryHarness } from '../workflow/jury-review-run.sqlite.test-helpers';

const { db, dispose } = installSqliteJuryHarness();
const noop = async () => {};
const stub = (names: string[]) => Object.fromEntries(names.map((n) => [n, noop]));

// Other warm-up steps.
mock.module('./startup-after-ready', () => stub(['completeWarmupThenSweep']));
mock.module('./startup-backfills', () => stub(['runStartupBackfills']));
mock.module('../core/orchestrator-instance', () => ({ workerManager: { initialize: noop } }));
mock.module('../workflow/ai-orchestra', () => ({
  AIOrchestra: { getInstance: () => ({ recoverOnStartup: noop }) },
}));
mock.module('../workflow/auto-merge-watcher', () => ({
  AutoMergeWatcher: { getInstance: () => ({ start: noop }) },
}));
mock.module('../workflow/workflow-legacy-migrator', () => stub(['migrateLegacyWorkflowFiles']));
mock.module('../workflow/workflow-reconciler', () => stub(['startWorkflowReconciler']));
mock.module('../memory', () => ({
  initializeMemorySystem: noop,
  memoryTaskQueue: { enqueue: noop },
}));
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
// Scheduler work other than the milestone check.
mock.module('../../src/services/user-behavior-service', () => ({
  UserBehaviorService: { updateBehaviorSummary: noop },
}));
mock.module('../memory/knowledge-reminder', () => stub(['scanAndRemind']));
mock.module('../memory/contradiction-sweep', () => stub(['drainStaleConflicts']));
mock.module('../memory/contradiction-negative-cleanup', () =>
  stub(['cleanupNegativeContradictions']),
);
mock.module('../memory/validation', () => stub(['revalidatePendingBacklog']));
mock.module('../workflow/learning/workflow-learning-optimizer', () =>
  stub(['generateOptimizationRules']),
);
mock.module('../scheduling/recurring-task-service', () => stub(['processAllPendingRecurrences']));
mock.module('../misc/tech-debt-liquidator', () => stub(['runScheduledTechDebtScan']));
mock.module('../analytics/project-health-monitor', () => stub(['runProjectHealthScan']));
mock.module('../ai/weekly-review-service', () => stub(['generateWeeklyReview']));
mock.module('../goals/goal-stall-notice', () => stub(['notifyStalledGoals']));

const { startWarmupUnlessRecovering } = await import('./startup-warmup');
const { BehaviorScheduler } = await import('../../src/services/behavior-scheduler');

const saved = process.env.RAPITAS_TASK901_MAINTENANCE;
afterAll(async () => {
  BehaviorScheduler.stop();
  if (saved === undefined) delete process.env.RAPITAS_TASK901_MAINTENANCE;
  else process.env.RAPITAS_TASK901_MAINTENANCE = saved;
  await dispose();
});

describe('startWarmupUnlessRecovering — milestone confirm notice', () => {
  test('runs the milestone check at scheduler start', async () => {
    const project = await db.project.create({ data: { name: 'ゴール' } });
    const milestone = await db.milestone.create({ data: { name: '節目', projectId: project.id } });
    // Finished without the completion entry, so only the boot check can notice it.
    await db.task.create({
      data: { title: '済んだ作業', status: 'done', milestoneId: milestone.id },
    });
    const notices = () =>
      db.notification.findMany({ where: { type: 'milestone_confirm_requested' } });

    delete process.env.RAPITAS_TASK901_MAINTENANCE;
    startWarmupUnlessRecovering();
    // The warm-up is fire-and-forget: poll for its effect.
    for (let i = 0; i < 150 && (await notices()).length === 0; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }

    const rows = await notices();
    expect(rows.map((n) => n.link)).toEqual([`/goals/detail?id=${project.id}`]);
  }, 15_000);
});
