/**
 * retro-cause-counts tests
 *
 * Pins that requirement replans count as replans (not repairs), and that the
 * effect reaches the completion handler (recordTaskOutcome) and the experiment
 * metrics. Imports go through the production entry points so the assertions hold across the module split.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { RetroTransitionRow } from './retro-types';

const noop = { info: () => {}, error: () => {}, warn: () => {}, debug: () => {}, fatal: () => {} };
mock.module('../../../config/logger', () => ({
  createLogger: () => noop,
  logger: noop,
  getBackendLogFilePath: () => '/tmp/backend.log',
}));

const findMany = mock((): Promise<RetroTransitionRow[]> => Promise.resolve([]));
mock.module('../../../config/database', () => ({
  prisma: {
    workflowTransition: { findMany, count: () => Promise.resolve(0) },
    task: { findUnique: () => Promise.resolve({ title: 'test task' }) },
    userSettings: { findFirst: () => Promise.resolve(null) },
  },
  ensureDatabaseConnection: () => Promise.resolve(),
}));

const sendAIMessage = mock(() => Promise.resolve({ content: '{"findings":[]}', tokensUsed: 1 }));
mock.module('../../../utils/ai-client', () => ({ sendAIMessage }));
mock.module('../../memory/concern-backlog-service', () => ({
  submitConcern: () => Promise.resolve(1),
}));
mock.module('../../memory/timeline', () => ({ appendEvent: () => Promise.resolve() }));
// The other completion-handler steps are stubbed so only the retrospective runs for real.
mock.module('../outcome-ideation-calibration', () => ({
  recordIdeationCalibration: () => Promise.resolve(),
}));
mock.module('../../memory/outcome-reinforcement', () => ({
  applyOutcomeReinforcement: () => Promise.resolve(),
  parseKnowledgeUsage: () => undefined,
  mergeKnowledgeUsage: () => undefined,
}));
mock.module('../../decision-ledger', () => ({ settleDecisions: () => Promise.resolve() }));
mock.module('../../memory/decision-journal', () => ({
  calibratePlanDecisionsForTask: () => Promise.resolve(),
}));
mock.module('../../memory/hypothesis-outcome-validation', () => ({
  validateHypothesesForTaskOutcome: () => Promise.resolve(),
}));
mock.module('../../self-learning/task-learning-recorder', () => ({
  recordTaskLearningArtifacts: () => Promise.resolve(),
}));
mock.module('../../self-learning/experiment-loop/experiment-lifecycle', () => ({
  updateExperimentProgress: () => Promise.resolve(),
}));
mock.module('../../memory/playbook/playbook-generate', () => ({
  maybeGeneratePlaybook: () => Promise.resolve(),
}));

const previousDataDir = process.env.RAPITAS_DATA_DIR;
const dataDir = mkdtempSync(join(tmpdir(), 'retro-cause-counts-test-'));
process.env.RAPITAS_DATA_DIR = dataDir;

const { buildEvidenceBundle, countCauses, isRoutineBudgetedRepair } =
  await import('./retro-evidence');
const { recordTaskOutcome } = await import('../outcome-telemetry');
const { writeRetroReviewEnabled } = await import('./retro-settings-store');
const { computeTaskMetrics } =
  await import('../../self-learning/experiment-loop/experiment-metrics');

afterAll(() => {
  if (previousDataDir === undefined) delete process.env.RAPITAS_DATA_DIR;
  else process.env.RAPITAS_DATA_DIR = previousDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

let nextId = 1;
const row = (cause: string): RetroTransitionRow => ({
  id: nextId++,
  fromStatus: 'plan_approved',
  toStatus: 'research_done',
  actor: 'system',
  cause,
  phase: null,
  metadata: '{}',
  invariantViolation: false,
  createdAt: new Date(nextId * 1000),
});

beforeEach(() => {
  findMany.mockReset();
  sendAIMessage.mockClear();
  writeRetroReviewEnabled(true);
});

describe('requirement replan cause counts', () => {
  test.each(['requirement_evidence_replan', 'requirement_replan_budget_exhausted'])(
    'counts %s as a replan only',
    (cause) => {
      const counts = countCauses([row(cause)]);
      expect(counts.replanCount).toBe(1);
      expect(counts.repairCount).toBe(0);
    },
  );

  test('requirement replans do not change repairCount', () => {
    const rows = [
      row('plan_invalid_replan'),
      row('requirement_evidence_replan'),
      row('requirement_replan_budget_exhausted'),
    ];

    const counts = countCauses(rows);
    expect(counts.replanCount).toBe(3);
    expect(counts.repairCount).toBe(1);
    expect(computeTaskMetrics(new Map([[1, rows]])).avgRepair).toBe(1);
  });

  test('a requirement replan makes a budgeted repair non-routine', () => {
    const bundle = buildEvidenceBundle([row('verify_repair'), row('requirement_evidence_replan')], {
      taskId: 1,
      title: 'test task',
    });
    expect(isRoutineBudgetedRepair(bundle)).toBe(false);
  });

  test('runProcessRetro calls the AI for a task with only a requirement replan', async () => {
    findMany.mockResolvedValue([row('requirement_evidence_replan')]);

    await recordTaskOutcome(1, 'completed');

    expect(sendAIMessage).toHaveBeenCalledTimes(1);
  });
});
