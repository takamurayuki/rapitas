/**
 * github-outage — notices and the records the supervisor and Rapi read (task 1731, acceptance 5/6/2)
 *
 * A 12-hour episode notifies once, also across a restart (the Notification row decides). The
 * stops recorded just before detection are listed at recovery. The waiting reason reaches the cycle
 * log (supervisor), Rapi's CI-wait section and the verifier instruction. State lives in a scratch
 * RAPITAS_DATA_DIR; the status page, gh and the database are fakes.
 */
import { describe, test, expect, beforeAll, afterAll, beforeEach, mock } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StatusSummary } from '../classify';

const MIN = 60_000;
const T0 = Date.parse('2026-12-03T00:00:00Z');
const OUTAGE: StatusSummary = {
  components: [{ name: 'Actions', status: 'major_outage' }],
  incidents: [],
};
const OK: StatusSummary = {
  components: [{ name: 'Actions', status: 'operational' }],
  incidents: [],
};

const notifications: { type: string; message: string; metadata: string }[] = [];
let priorRows: { taskId: number; cause: string; createdAt: Date }[] = [];
let priorReadFailures = 0;
const events: { evt: string; fields: Record<string, unknown> }[] = [];

mock.module('../../../observability', () => ({
  logCycleEvent: (evt: string, fields: Record<string, unknown> = {}) =>
    events.push({ evt, fields }),
  getCycleLogFilePath: () => '',
}));
const noopLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../../../config/logger', () => ({
  createLogger: () => noopLogger,
  logger: noopLogger,
}));
mock.module('../../../../config/database', () => ({
  prisma: {
    notification: {
      findFirst: async ({ where }: { where: { type: string; metadata: { contains: string } } }) =>
        notifications.find(
          (n) => n.type === where.type && n.metadata.includes(where.metadata.contains),
        ) ?? null,
      create: async ({ data }: { data: (typeof notifications)[number] }) =>
        notifications.push(data),
    },
    workflowTransition: {
      findFirst: async () => null,
      findMany: async () => {
        if (priorReadFailures > 0) {
          priorReadFailures -= 1;
          throw new Error('停止履歴の一時的な読み取り失敗');
        }
        return priorRows;
      },
    },
    agentSession: { findFirst: async () => ({ worktreePath: '/wt' }) },
    agentExecution: { findFirst: async () => ({ id: 5 }) },
    task: { findUnique: async () => ({ acceptanceCriteria: null }) },
  },
  ensureDatabaseConnection: async () => {},
}));

// The verifier-context collaborators, as in workflow-verifier-context.test.ts.
const passThrough = async (...args: unknown[]) => (args[args.length - 1] as () => unknown)();
mock.module('../../workflow-stage-timing', () => ({ observeWorkflowStage: passThrough }));
mock.module('../../workflow-context-snapshot', () => ({ snapshotSection: passThrough }));
mock.module('../../workflow-file-utils', () => ({ readWorkflowFile: async () => null }));
mock.module('../../workflow-memory-context', () => ({ buildMemoryContext: async () => '' }));
mock.module('../../workflow-hypothesis-context', () => ({
  buildHypothesisContext: async () => '',
}));
mock.module('../../phase-critic', () => ({ buildCriticLessonsSection: async () => '' }));
mock.module('../../workflow-gate-precision-context', () => ({
  buildGatePrecisionContext: async () => '',
}));
mock.module('../../../task/task-resolver', () => ({
  resolvePreferredBaseBranch: async () => 'develop',
}));
mock.module('../../workflow-context-metrics', () => ({ recordContextMetrics: async () => {} }));
mock.module('../../learning/repair-risk-tactic-section', () => ({
  buildRepairRiskTacticSection: async () => '',
}));
mock.module('../../verify-previous-round', () => ({ buildPreviousRoundSection: async () => '' }));
mock.module('../../planner-interleaving-guidance', () => ({
  withInterleavingCheck: (s: string) => s,
}));
mock.module('../../red-evidence-guidance', () => ({
  verifierRedEvidenceGuidance: () => 'RED-GUIDANCE',
}));
mock.module('../../live-process-guidance', () => ({ liveProcessGuidance: () => '' }));
mock.module('../../../agents/orchestrator/git-operations/core/diff-structured', () => ({
  getDiff: async () => [],
}));
mock.module('../../../agents/verification/review-diff-fingerprint', () => ({
  fingerprintDiff: () => 'fp',
}));
mock.module('../../../agents/verification/acceptance-self-check', () => ({
  resolveAcceptanceCriteria: () => [],
}));
mock.module('../../../agents/verification/verification-measurement-record', () => ({
  recordVerificationMeasurement: async () => {},
}));
mock.module('../../../agents/verification/automated-verifier', () => ({
  runAutomatedVerification: async () => ({
    ok: true,
    verdict: 'pass',
    summary: '',
    changedFiles: [],
    checks: [],
  }),
  renderVerificationMarkdown: () => '',
  requiresTestsForTask: () => true,
}));
mock.module('../../plan-growth/plan-carve-out', () => ({
  buildCarveOutVerifierSection: async () => '',
}));

let dataDir = '';
let gate: typeof import('../gate');
let state: typeof import('../state');
let clock = T0;
let status: StatusSummary | null = OUTAGE;

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'gh-outage-'));
  process.env.RAPITAS_DATA_DIR = dataDir;
  gate = await import('../gate');
  state = await import('../state');
});

afterAll(() => {
  delete process.env.RAPITAS_DATA_DIR;
  rmSync(dataDir, { recursive: true, force: true });
});

beforeEach(() => {
  state._resetGithubOutageStateForTests();
  notifications.length = 0;
  events.length = 0;
  priorRows = [];
  priorReadFailures = 0;
  clock = T0;
  status = OUTAGE;
  gate._setGithubOutageDepsForTests({ now: () => clock, fetchStatus: async () => status });
});

async function observeAt(minutes: number): Promise<void> {
  clock = T0 + minutes * MIN;
  await gate.observeGithubOutage();
}

const longNotices = () => notifications.filter((n) => n.type === 'github_outage_long');
const candidate = {
  taskId: 11,
  prNumber: 101,
  cwd: tmpdir(),
  taskTitle: 't',
  baseBranch: 'develop',
  threshold: 5,
  completedAt: null,
  mode: 'merge' as const,
};

describe('12-hour notice', () => {
  test('once, also after a restart and after a lost state save', async () => {
    await observeAt(0);
    await gate.outageHoldsCandidate({ ...candidate });
    await observeAt(12 * 60 + 1);
    await observeAt(12 * 60 + 2);
    expect(longNotices()).toHaveLength(1);
    expect(longNotices()[0]?.message).toContain('#11 PR #101');

    state._resetGithubOutageStateForTests({ reload: true }); // restart: reload the state file
    await observeAt(12 * 60 + 3);
    expect(longNotices()).toHaveLength(1);

    // The notice was created but the state save that records it was lost.
    delete state.getOutageState().episode!.notifiedAt;
    state.saveOutageState();
    state._resetGithubOutageStateForTests({ reload: true });
    await observeAt(12 * 60 + 4);
    expect(longNotices()).toHaveLength(1);
    expect(events.filter((e) => e.evt === 'github.outage_long')).toHaveLength(1);
  });

  test('not at 11 h 59 min, nor at exactly 12 h', async () => {
    await observeAt(0);
    await observeAt(11 * 60 + 59);
    await observeAt(12 * 60);
    expect(longNotices()).toHaveLength(0);
  });

  test('a new episode after recovery notifies again (it is a different outage)', async () => {
    await observeAt(0);
    await observeAt(12 * 60 + 1);
    status = OK;
    await observeAt(12 * 60 + 3);
    await observeAt(12 * 60 + 5);
    status = OUTAGE;
    await observeAt(13 * 60);
    await observeAt(25 * 60 + 1);
    expect(longNotices()).toHaveLength(2);
  });
});

describe('stops recorded just before detection (d4=A)', () => {
  test('復旧通知の読取失敗は再起動後も再試行し、成功後は重複しない', async () => {
    priorRows = [{ taskId: 77, cause: 'auto_merge_exhausted', createdAt: new Date(T0 - 20 * MIN) }];
    await observeAt(0);
    status = OK;
    await observeAt(10);
    priorReadFailures = 1;
    await observeAt(12);
    expect(notifications).toHaveLength(0);
    state._resetGithubOutageStateForTests({ reload: true });
    await observeAt(13);
    await observeAt(14);
    expect(notifications.filter((n) => n.type === 'github_outage_prior_stops')).toHaveLength(1);
  });
  test('listed once at recovery, not undone', async () => {
    priorRows = [{ taskId: 77, cause: 'auto_merge_exhausted', createdAt: new Date(T0 - 20 * MIN) }];
    await observeAt(0);
    status = OK;
    await observeAt(10);
    await observeAt(12);
    const prior = notifications.filter((n) => n.type === 'github_outage_prior_stops');
    expect(prior).toHaveLength(1);
    expect(prior[0]?.message).toContain('#77 auto_merge_exhausted');
    expect(events.some((e) => e.evt === 'github.outage_recovered')).toBe(true);
  });

  test('nothing before detection, no notice', async () => {
    await observeAt(0);
    status = OK;
    await observeAt(10);
    await observeAt(12);
    expect(notifications).toHaveLength(0);
  });
});

describe('the waiting reason is readable', () => {
  test('cycle log: held once per task and episode, with cause github_outage', async () => {
    await observeAt(0);
    expect(await gate.outageHoldsCandidate({ ...candidate })).toBe(true);
    await observeAt(1);
    expect(await gate.outageHoldsCandidate({ ...candidate })).toBe(true);
    const held = events.filter((e) => e.evt === 'github.outage_task_held');
    expect(held).toHaveLength(1);
    expect(held[0]?.fields).toMatchObject({
      task: 11,
      prNumber: 101,
      cause: 'github_outage',
      kind: 'outage',
    });
    expect(events.some((e) => e.evt === 'github.outage_started')).toBe(true);
  });

  test("Rapi's CI-wait section names the task and the reason; nothing when there is no outage", async () => {
    const { awaitingCi } = await import('../../../assistant/status/status-sections');
    const source = { listActiveThemes: async () => [], listAwaitingCi: async () => [] } as never;
    const none = await awaitingCi(source, []);
    expect(none.lines.join('\n')).not.toContain('GitHub');

    await observeAt(0);
    await gate.outageHoldsCandidate({ ...candidate });
    const held = await awaitingCi(source, []);
    expect(held.lines[0]).toContain('GitHub の障害で待っています（障害中');
    expect(held.lines[0]).toContain('#11 PR #101');
    expect(held.lines).toContain('CI 待ちのタスクはありません');
  });
});

describe('verifier instruction', () => {
  const build = async (language: 'ja' | 'en') => {
    const { buildVerifierContext } = await import('../../workflow-verifier-context');
    const texts = { planHeader: '', diffHeader: '', instruction: 'BASE-INSTRUCTION' } as never;
    return buildVerifierContext(
      1731,
      'verifier',
      { title: 't', description: 'd' },
      language,
      'standard',
      '',
      texts,
      '',
    );
  };

  test('during an outage the last instruction says CI is not a reason to fail (ja and en)', async () => {
    await observeAt(0);
    const ja = await build('ja');
    expect(ja).toContain('## GitHub の障害中の判定（この節は CI に関する前の指示より優先）');
    expect(ja).toContain('CI の失敗・未実行・順番待ち・取り消しを、失敗の理由にしないでください');
    expect(ja).toContain('ローカルで再現する失敗');
    expect(ja.indexOf('GitHub の障害中の判定')).toBeGreaterThan(ja.indexOf('RED-GUIDANCE'));
    const en = await build('en');
    expect(en).toContain(
      'Do NOT count a CI failure, a CI that has not run, a queued run or a cancelled run',
    );
  });

  test('no outage, no section', async () => {
    expect(await build('ja')).not.toContain('GitHub の障害中の判定');
  });
});
