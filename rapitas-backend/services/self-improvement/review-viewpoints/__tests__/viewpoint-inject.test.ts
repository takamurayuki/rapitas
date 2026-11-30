/**
 * viewpoint-inject.test — related viewpoint types, and only the top ones, reach
 * the implementer's self-check section (task 1586, acceptance 2 and 4).
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import {
  fakeClock,
  fakeEvents,
  fakeFailure,
  evolutions,
  resetViewpointFakes,
  seedTransition,
} from './viewpoint-fake.fixture';

let plan: string | null = null;
let research: string | null = null;
mock.module('../../../workflow/workflow-file-utils', () => ({
  readWorkflowFile: async (_t: number, kind: string) =>
    kind === 'plan' ? plan : kind === 'research' ? research : null,
}));
mock.module('../../../workflow/workflow-memory-context', () => ({
  buildMemoryContext: async () => '',
}));
mock.module('../../../workflow/workflow-pitfall-context', () => ({
  buildKnownPitfallsSection: async () => '',
}));
mock.module('../../../workflow/workflow-hypothesis-context', () => ({
  buildHypothesisContext: async () => '',
}));
mock.module('../../../workflow/workflow-case-context', () => ({
  buildCaseContext: async () => '',
}));
mock.module('../../../workflow/workflow-goal-anchor', () => ({ buildGoalAnchor: async () => '' }));
mock.module('../../../workflow/workflow-context-metrics', () => ({
  recordContextMetrics: async () => {},
}));
mock.module('../../../workflow/workflow-context-snapshot', () => ({
  snapshotSection: async (_t: number, _k: string, build: () => Promise<string>) => build(),
}));
mock.module('../../../workflow/learning/repair-risk-tactic-section', () => ({
  buildRepairRiskTacticSection: async () => '',
}));
mock.module('../../../workflow/phase-critic', () => ({
  buildCriticLessonsSection: async () => '',
}));

const { buildImplementerContext } = await import('../../../workflow/workflow-implementer-context');
const { implementerSelfCheckPrompt, appendViewpointProbes } =
  await import('../../../workflow/workflow-verification-evidence-prompt');
const { changeScope, selectViewpoints } = await import('../viewpoint-select');
const { readInjections } = await import('../viewpoint-store');
const { withReviewViewpoints, loadPastViewpoints } = await import('..');
const { recordSelfVerifyMiss } = await import('../../../workflow/self-verify-miss/miss-record');
const { seedJob } = await import('../../../workflow/self-verify-miss/timeline-fake.fixture');

const NOW = new Date();
const planFor = (...files: string[]) =>
  `# 計画\n\n## 変更予定ファイル\n\n${files.map((f) => `- \`${f}\``).join('\n')}\n`;

beforeEach(() => {
  resetViewpointFakes();
  fakeClock.now = new Date(NOW.getTime() - 3_600_000);
  plan = null;
  research = null;
});

const bounce = (taskId: number, summary: string, file: string) =>
  seedTransition(
    taskId,
    'verify_repair',
    {
      reason: `差分レビュー不合格: ${summary}`,
      findings: [{ severity: 'major', summary, gating: true, evidence: `${file}:1` }],
    },
    new Date(NOW.getTime() - 3_600_000),
  );

const context = (language: 'ja' | 'en' = 'ja') =>
  buildImplementerContext(
    500,
    { title: 'docs', description: null },
    language,
    'standard',
    'INFO',
    {
      leadWithPlan: 'L',
      leadNoPlan: 'L',
      constraints: implementerSelfCheckPrompt(language),
    } as never,
    'Q',
    'S',
  );

describe('implementer context', () => {
  test('a related type is in the self-check section, an unrelated one is not', async () => {
    plan = planFor('services/pay/charge.ts');
    bounce(1, '照会に失敗すると課金状態が壊れる', 'services/pay/charge.ts');
    bounce(2, '画面の一覧が0件だと落ちる', 'app/other/list.tsx');
    const ctx = await context();
    const probe = ctx.indexOf('照会に失敗すると課金状態が壊れる');
    expect(probe).toBeGreaterThan(ctx.indexOf('渡す前の自己点検'));
    expect(probe).toBeLessThan(ctx.indexOf('当てはまらない観点は省いてよい'));
    expect(ctx).toContain('過去に指摘された観点');
    expect(ctx).not.toContain('画面の一覧が0件だと落ちる');
    expect((await readInjections(NOW)).map((i) => [i.taskId, i.typeId])).toEqual([
      [500, 'query_failure'],
    ]);
  });

  test('building the context twice records one injection', async () => {
    plan = planFor('services/pay/charge.ts');
    bounce(1, '照会に失敗すると課金状態が壊れる', 'services/pay/charge.ts');
    await Promise.all([context(), context('en')]);
    expect(await readInjections(NOW)).toHaveLength(1);
  });

  test('without a plan the paths in research.md are the change scope', async () => {
    research = '対象は `services/pay/charge.ts` です';
    bounce(1, '照会に失敗すると課金状態が壊れる', 'services/pay/charge.ts');
    expect(await context()).toContain('照会に失敗すると課金状態が壊れる');
  });

  test('no change scope reads nothing and adds nothing', async () => {
    bounce(1, '照会に失敗すると課金状態が壊れる', 'services/pay/charge.ts');
    expect(await context()).not.toContain('過去に指摘された観点');
    expect(fakeEvents).toEqual([]);
  });

  test('a failed read returns the constraints unchanged', async () => {
    fakeFailure.transitions = true;
    const files = { plan: planFor('services/pay/charge.ts'), research: null };
    expect(await withReviewViewpoints(500, 'CONSTRAINTS', files, 'ja', NOW)).toBe('CONSTRAINTS');
    expect(await loadPastViewpoints(500, files.plan, NOW)).toEqual([]);
  });
});

describe('judgment miss to the next task', () => {
  test('a recorded miss reaches the instructions of another task', async () => {
    seedJob(40, 'run-40', { at: new Date(NOW.getTime() - 3_700_000) });
    await recordSelfVerifyMiss({
      taskId: 40,
      gate: 'verify',
      reason: '順番が入れ替わると同じ通知が送られる',
      files: ['services/pay/notify.ts'],
    });
    plan = planFor('services/pay/notify.ts');
    const ctx = await context();
    expect(ctx).toContain('順番が入れ替わると同じ通知が送られる');
    expect(ctx).toContain('条件付き更新');
  });
});

describe('selection', () => {
  const observation = (typeId: string, file: string, n = 0) => ({
    key: `${typeId}-${file}-${n}`,
    typeId,
    taskId: n,
    source: 'verify' as const,
    text: `${typeId} の指摘\n二行目`,
    fix: 'f',
    files: file ? [file] : [],
    bounceKind: 'other' as const,
    reasonKey: `${n}`,
    selfVerifyMiss: false,
    occurredAt: NOW.toISOString(),
  });
  const FILE = 'services/pay/charge.ts';

  test('at most five types, ordered by relation, then count, then id', () => {
    const rows = [
      ...['test_gap', 'real_call', 'boundary', 'empty_input', 'partial_failure'].map((t) =>
        observation(t, 'services/pay/other.ts'),
      ),
      observation('query_failure', FILE),
      observation('idempotency', FILE),
      observation('idempotency', FILE, 1),
      observation('file_size', 'unrelated/x.ts'),
    ];
    const ids = selectViewpoints(rows, [FILE], new Map()).map((v) => v.typeId);
    expect(ids).toEqual([
      'idempotency',
      'query_failure',
      'boundary',
      'empty_input',
      'partial_failure',
    ]);
  });

  test('a path condition relates a type without a shared file; no file relates nothing', () => {
    const rows = [observation('i18n_source', ''), observation('test_gap', '')];
    expect(
      selectViewpoints(rows, ['web/messages/ja.json'], new Map()).map((v) => v.typeId),
    ).toEqual(['i18n_source']);
    expect(selectViewpoints(rows, [], new Map())).toEqual([]);
  });

  test('an approved wording replaces the probe and each line is one capped line', () => {
    const [v] = selectViewpoints(
      [observation('query_failure', FILE)],
      [FILE],
      new Map([['query_failure', `承認した文言 ${'長'.repeat(300)}`]]),
    );
    expect(v!.line.ja).toContain('承認した文言');
    expect(v!.line.ja).not.toContain('\n');
    expect(v!.line.ja.length).toBeLessThanOrEqual(200);
  });

  test('the approved row in PromptEvolution is the one injected', async () => {
    bounce(1, '照会に失敗すると課金状態が壊れる', FILE);
    evolutions.push({
      id: 1,
      basePromptKey: 'review_viewpoint_query_failure',
      category: '観点',
      reason: null,
      afterPrompt: '承認済みの新しい文言',
      status: 'viewpoint_approved',
      createdAt: NOW,
    });
    const out = await loadPastViewpoints(500, planFor(FILE), NOW);
    expect(out[0]).toContain('承認済みの新しい文言');
  });

  test('change scope prefers the plan declaration', () => {
    expect(changeScope(planFor(FILE), '`research/only.ts`')).toEqual([FILE]);
    expect(changeScope(null, null)).toEqual([]);
  });

  test('probes go before the skip line, or at the end when it is missing', () => {
    expect(appendViewpointProbes('A', [], 'ja')).toBe('A');
    expect(appendViewpointProbes('A', ['x'], 'ja').endsWith('  - x\n')).toBe(true);
    const en = appendViewpointProbes(implementerSelfCheckPrompt('en'), ['x'], 'en');
    expect(en.indexOf('  - x')).toBeLessThan(en.indexOf('Skip probes that do not apply'));
  });
});
