/**
 * light-seat-run.test
 *
 * Which jury decides a review, driven through the real review entry point so
 * the wiring from the diff to the route is covered: heavy for code and
 * protected files, shadow until the criteria hold, light (with sampling)
 * afterwards. Infrastructure is mocked at the module boundary. The light seat
 * assignment itself is in tests/services/jury-seats-light.test.ts.
 */
import { describe, it, expect, mock, beforeEach, afterEach } from 'bun:test';

type DiffFile = { filename: string; status: string; patch: string };
const DOCS: DiffFile[] = [{ filename: 'docs/a.md', status: 'modified', patch: '+line' }];
let diffFiles: DiffFile[] = DOCS;
mock.module('../../orchestrator/git-operations/core/diff-structured', () => ({
  getDiff: mock(async () => diffFiles),
}));

const PASS = '{"verdict":"pass","severity":0,"reasons":[]}';
// A fail needs an evidenced finding; a reasons-only fail reads as unreadable.
const FAIL = JSON.stringify({
  verdict: 'fail',
  severity: 80,
  findings: [{ summary: 'broken', severity: 'blocker', evidence: 'docs/a.md:1' }],
});
const HEAVY = ['gpt-6-astra', 'claude-opus-5-5'];
const LIGHT = ['gpt-6.1-sol', 'claude-sonnet-5-5'];
let heavyAnswer = PASS;
let lightAnswer = PASS;
const sendAIMessage = mock(async (o: { model: string }) => ({
  content: LIGHT.includes(o.model) ? lightAnswer : heavyAnswer,
}));
mock.module('../../../../utils/ai-client', () => ({
  sendAIMessage,
  getAuxAiMode: () => 'cli',
}));
let cliVendors: Array<'anthropic' | 'openai'> = ['anthropic', 'openai'];
mock.module('../../../ai/model-tier-table/configured-vendors', () => ({
  resolveConfiguredVendors: async () => ({ configured: cliVendors, unconfigured: [] }),
}));
mock.module('../../../workflow/workflow-file-utils', () => ({
  resolveWorkflowDir: mock(async () => ({ dir: '/wf/1' })),
  readWorkflowFile: mock(async () => 'plan content'),
}));

type Event = { eventType: string; payload: Record<string, unknown> };
const appendEvent = mock(async (_e: Event) => ({ id: 1 }));
mock.module('../../../memory/timeline', () => ({
  appendEvent,
  queryEvents: mock(async () => ({ events: [], total: 0 })),
}));
const recordReviewCost = mock(async (_p: { jurors: Array<{ model?: string }> }) => 0);
mock.module('../review-cost-record', () => ({ recordReviewCost }));
mock.module('../../../observability/decision-trace', () => ({ recordDecision: async () => {} }));
mock.module('../../../workflow/verifier-tier-relief/relief-ledger', () => ({
  loadProblems: mock(async () => []),
}));

let executorModel = 'claude-opus-5-5';
let ledgerRows: Array<{ payload: string }> = [];
let ledgerError: Error | null = null;
mock.module('../../../../config/database', () => ({
  prisma: {
    agentExecution: {
      findFirst: mock(async () => null),
      findMany: mock(async () => [{ modelName: executorModel }]),
    },
    agentExecutionConfig: { findUnique: mock(async () => null) },
    task: { findUnique: mock(async () => ({ title: 'Task', acceptanceCriteria: null })) },
    $transaction: async (op: (tx: unknown) => unknown) =>
      op((await import('../../../../config/database')).prisma),
    timelineEvent: {
      findFirst: mock(async () => null),
      create: mock(async () => ({ id: 1 })),
      findMany: mock(async () => {
        if (ledgerError) throw ledgerError;
        return ledgerRows;
      }),
    },
  },
}));
mock.module('../../../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));

const { reviewDiffAdversarially, resetJurorHealth } = await import('../adversarial-diff-review');
const { runTwoSeatJury } = await import('../two-seat-jury-run');
const { flushLightShadows } = await import('./light-seat-run');
const { flushCandidateShadows } = await import('../candidate-shadow/candidate-shadow-run');
const { isSampledReview } = await import('./light-seat-ledger');
const { fingerprintDiff } = await import('../review-diff-fingerprint');
const { __resetCooldowns } = await import('../../../ai/provider-cooldown');

const SEAT_KEY = 'codex:gpt-6.1-sol+claude:sonnet';
/** Fifty agreeing shadow rows: the switch criteria hold for SEAT_KEY. */
function satisfy(seatKey = SEAT_KEY): void {
  ledgerRows = Array.from({ length: 50 }, (_, i) => ({
    payload: JSON.stringify({
      taskId: 1000 + i,
      diffFingerprint: 'fp',
      seatKey,
      reviewedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
      heavyVerdict: 'pass',
      lightVerdict: 'pass',
      match: true,
    }),
  }));
}
/** A task id whose review of the docs diff is (not) picked for sampling. */
function taskIdWhere(sampled: boolean): number {
  const fp = fingerprintDiff(DOCS)!;
  let id = 1;
  while (isSampledReview(id, fp) !== sampled) id += 1;
  return id;
}
async function review(taskId = taskIdWhere(false), suppressEventLog = false) {
  const result = await reviewDiffAdversarially({ taskId, worktreePath: '/wt', suppressEventLog });
  await flushLightShadows();
  return result;
}
const asked = () => sendAIMessage.mock.calls.map((c) => c[0].model);
const events = (type: string) =>
  appendEvent.mock.calls.map((c) => c[0]).filter((e) => e.eventType === type);
const seatPolicy = () =>
  (events('adversarial_review')[0].payload.seating as { seatPolicy?: string }).seatPolicy;

beforeEach(() => {
  diffFiles = DOCS;
  heavyAnswer = PASS;
  lightAnswer = PASS;
  cliVendors = ['anthropic', 'openai'];
  executorModel = 'claude-opus-5-5';
  ledgerRows = [];
  ledgerError = null;
  sendAIMessage.mockClear();
  appendEvent.mockClear();
  recordReviewCost.mockClear();
  resetJurorHealth();
  __resetCooldowns();
  delete process.env.RAPITAS_JURY_MODELS;
});
afterEach(() => {
  delete process.env.RAPITAS_JURY_MODELS;
});

describe('今の席のまま', () => {
  it.each([
    ['code を含む', 'services/a.ts'],
    ['保護されたファイルを含む', 'AGENTS.md'],
  ])('%s差分は、基準達成でも今の席だけで影の記録なし', async (_label, filename) => {
    satisfy();
    diffFiles = [...DOCS, { filename, status: 'modified', patch: '+x' }];
    await review();
    expect(asked()).toEqual(HEAVY);
    expect(events('light_seat_shadow')).toEqual([]);
    expect(events('light_seat_saved')).toEqual([]);
    expect(seatPolicy()).toBeUndefined();
  });

  it('suppressEventLog（ドライラン）は軽い席を呼ばず記録しない', async () => {
    satisfy();
    await review(taskIdWhere(false), true);
    expect(asked()).toEqual(HEAVY);
    expect(appendEvent).not.toHaveBeenCalled();
  });

  it('RAPITAS_JURY_MODELS の指定は上書きしない', async () => {
    satisfy();
    process.env.RAPITAS_JURY_MODELS = 'gpt-6-astra,opus,gpt-6-astra';
    await review();
    expect(asked()).toEqual(HEAVY);
    expect(events('light_seat_saved')).toEqual([]);
  });

  it('premium の席が減らないホストでは影の実行もしない', async () => {
    cliVendors = ['anthropic'];
    executorModel = 'claude-sonnet-5-5';
    await review();
    expect(sendAIMessage).toHaveBeenCalledTimes(2);
    expect(events('light_seat_shadow')).toEqual([]);
  });
});

describe('影の実行', () => {
  it('基準未達は今の席の判定を使い、軽い席の fail は不一致として残るだけ', async () => {
    lightAnswer = FAIL;
    const result = await review(7);
    expect(result.verdict).toBe('pass');
    expect(asked().sort()).toEqual([...HEAVY, ...LIGHT].sort());
    expect(seatPolicy()).toBe('shadow');
    expect(events('light_seat_shadow')[0].payload).toMatchObject({
      taskId: 7,
      seatKey: SEAT_KEY,
      heavyVerdict: 'pass',
      lightVerdict: 'fail',
      match: false,
      sampled: false,
      kinds: { docs: 1 },
      summary: { matched: 0, mismatched: 1 },
    });
    // Both juries' spend is recorded.
    expect(recordReviewCost).toHaveBeenCalledTimes(2);
  });

  it('台帳が読めないときは影の実行（今の席の判定）', async () => {
    ledgerError = new Error('db down');
    heavyAnswer = FAIL;
    const result = await review();
    expect(result.verdict).toBe('fail');
    expect(seatPolicy()).toBe('shadow');
    expect(events('light_seat_shadow')).toHaveLength(1);
  });

  it('軽い席が回答しなければ unknown として記録する', async () => {
    lightAnswer = 'not json';
    await review();
    expect(events('light_seat_shadow')[0].payload).toMatchObject({
      lightVerdict: 'unknown',
      match: null,
    });
  });

  it('基準達成後の抜き取り対象は今の判定を使い sampled で記録する', async () => {
    satisfy();
    lightAnswer = FAIL;
    const result = await review(taskIdWhere(true));
    expect(result.verdict).toBe('pass');
    expect(seatPolicy()).toBe('sampled');
    expect(events('light_seat_shadow')[0].payload).toMatchObject({ sampled: true });
    expect(events('light_seat_saved')).toEqual([]);
  });

  it('差分の指紋がなければ、基準達成でも今の席の判定', async () => {
    satisfy();
    const run = await runTwoSeatJury(
      'prompt',
      { taskTitle: 't', acceptanceCriteria: [], planContent: '', diffText: 'd' },
      { taskId: 1, diff: { files: DOCS, diffFingerprint: null } },
    );
    await flushLightShadows();
    expect(run.seating.seatPolicy).toBe('shadow');
  });

  it('別の席の組の実績では切り替えない', async () => {
    satisfy('other');
    await review();
    expect(seatPolicy()).toBe('shadow');
  });
});

describe('候補の影の実行（candidate-shadow/）', () => {
  const CANDIDATE = 'gpt-9-candidate';
  const KEYS = ['RAPITAS_CANDIDATE_SHADOW_RATE', 'RAPITAS_CANDIDATE_SHADOW_CANDIDATES'] as const;
  afterEach(() => {
    for (const key of KEYS) delete process.env[key];
  });

  it.each([
    ['影の実行', () => {}, 'shadow'],
    ['軽い席の判定', () => satisfy(), 'light'],
  ])('重い席と軽い席の採用結果を候補の有無で保持する（%s）', async (...row) => {
    const [, arrange, policy] = row;
    arrange();
    const without = await review();
    appendEvent.mockClear();
    sendAIMessage.mockClear();
    process.env.RAPITAS_CANDIDATE_SHADOW_RATE = '1';
    process.env.RAPITAS_CANDIDATE_SHADOW_CANDIDATES = `codex:${CANDIDATE}`;
    const result = await review();
    await flushCandidateShadows();
    expect([result.verdict, result.seats]).toEqual([without.verdict, without.seats]);
    expect(seatPolicy()).toBe(policy);
    expect(events('candidate_shadow').map((e) => e.payload.role)).toEqual([
      'reviewer-1',
      'reviewer-2',
    ]);
    // Started once per review, from one place.
    expect(sendAIMessage.mock.calls.filter((c) => c[0].model === CANDIDATE)).toHaveLength(2);
  });
});

describe('軽い席の判定', () => {
  it('基準達成で抜き取り対象外なら重い席を呼ばず、taskId と省いた回数を記録する', async () => {
    satisfy();
    const taskId = taskIdWhere(false);
    lightAnswer = FAIL;
    const result = await review(taskId);
    expect(result.verdict).toBe('fail');
    expect(asked()).toEqual(LIGHT);
    expect(seatPolicy()).toBe('light');
    expect(events('light_seat_saved')[0].payload).toMatchObject({
      taskId,
      savedCalls: 2,
      lightModels: LIGHT,
      replacedModels: HEAVY,
    });
    expect(events('light_seat_shadow')).toEqual([]);
  });

  it('軽い席が回答しなければ重い席の判定を使い、省いた記録はしない', async () => {
    satisfy();
    lightAnswer = 'not json';
    const result = await review();
    expect(result.verdict).toBe('pass');
    expect(asked()).toEqual([...LIGHT, ...HEAVY]);
    expect(events('light_seat_saved')).toEqual([]);
    expect(seatPolicy()).toBeUndefined();
    // The unanswered light calls were still paid for.
    expect(recordReviewCost).toHaveBeenCalledTimes(2);
  });

  it('Claude だけのホスト: premium が1席減るので省いた回数は1', async () => {
    cliVendors = ['anthropic'];
    satisfy('claude:sonnet+claude:opus');
    await review();
    expect(events('light_seat_saved')[0].payload).toMatchObject({ savedCalls: 1 });
  });
});
