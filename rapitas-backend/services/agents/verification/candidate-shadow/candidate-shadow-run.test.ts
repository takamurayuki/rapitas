/**
 * candidate-shadow-run.test
 *
 * The candidate shadow driven through the real review entry point: the same
 * prompt as the current seats, an unchanged production result, what is
 * recorded, and when nothing is run. Infrastructure is mocked at the module
 * boundary.
 */
import { describe, it, expect, mock, beforeEach, afterAll } from 'bun:test';

type DiffFile = { filename: string; status: string; patch: string };
const CODE: DiffFile[] = [{ filename: 'services/a.ts', status: 'modified', patch: '+SECRETLINE' }];
let diffFiles: DiffFile[] = CODE;
mock.module('../../orchestrator/git-operations/core/diff-structured', () => ({
  getDiff: mock(async () => diffFiles),
}));

const CANDIDATE = 'gpt-9-candidate';
const finding = (criterion: string | undefined, summary: string) => ({
  summary,
  severity: 'blocker',
  evidence: 'services/a.ts:1',
  ...(criterion ? { criterion } : {}),
});
const reply = (verdict: 'pass' | 'fail', findings: unknown[] = []) =>
  JSON.stringify({ verdict, severity: verdict === 'fail' ? 80 : 0, reasons: [], findings });
let currentAnswer = reply('pass');
let candidateAnswer = reply('pass');
let candidateError: Error | null = null;
let candidateGate: Promise<void> | null = null;
let currentError: { model: string; error: Error } | null = null;
let splitReviewers = false;
type Sent = {
  model: string;
  cliRoute?: string;
  systemPrompt?: string;
  messages: Array<{ content: string }>;
};
const REVIEWER_PROMPT = 'You are a meticulous, skeptical senior code reviewer.';
const sendAIMessage = mock(async (o: Sent) => {
  if (currentError?.model === o.model) throw currentError.error;
  // A dispute the verifier cannot settle: the review is held for a human.
  if (splitReviewers && o.model !== CANDIDATE) {
    if (o.systemPrompt !== REVIEWER_PROMPT) return { content: 'not json' };
    const fail = reply('fail', [finding('受入基準1', 'disputed')]);
    return { content: o.model === 'gpt-6-astra' ? fail : reply('pass') };
  }
  if (o.model === CANDIDATE) {
    if (candidateError) throw candidateError;
    if (candidateGate) await candidateGate;
    return { content: candidateAnswer, tokensUsed: 111 };
  }
  return { content: currentAnswer, tokensUsed: 222 };
});
let auxMode = 'cli';
mock.module('../../../../utils/ai-client', () => ({
  sendAIMessage,
  getAuxAiMode: () => auxMode,
}));
mock.module('../../../ai/model-tier-table/configured-vendors', () => ({
  resolveConfiguredVendors: async () => ({
    configured: ['anthropic', 'openai'],
    unconfigured: [],
  }),
}));
mock.module('../../../workflow/workflow-file-utils', () => ({
  resolveWorkflowDir: mock(async () => ({ dir: '/wf/1' })),
  readWorkflowFile: mock(async () => 'plan content'),
}));
type Event = { eventType: string; payload: Record<string, unknown> };
let candidateWriteError: Error | null = null;
const appendEvent = mock(async (e: Event) => {
  if (candidateWriteError && e.eventType === 'candidate_shadow') throw candidateWriteError;
  return { id: 1 };
});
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
let reservations: Array<{ actorId: string; payload: string }> = [];
mock.module('../../../../config/database', () => ({
  prisma: {
    agentExecution: {
      findFirst: mock(async () => null),
      findMany: mock(async () => [{ modelName: executorModel }]),
    },
    agentExecutionConfig: { findUnique: mock(async () => null) },
    task: { findUnique: mock(async () => ({ title: 'Task', acceptanceCriteria: null })) },
    timelineEvent: {
      findMany: mock(async (q: { where: { eventType: string } }) =>
        q.where.eventType === 'candidate_shadow' ? reservations : [],
      ),
      findFirst: mock(async () => null),
      create: mock(async (q: { data: { actorId: string; payload: string } }) => {
        reservations.push(q.data);
        return { id: reservations.length };
      }),
    },
    $transaction: async (op: (tx: unknown) => unknown) =>
      op((await import('../../../../config/database')).prisma),
  },
}));
mock.module('../../../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));

const { reviewDiffAdversarially, resetJurorHealth } = await import('../adversarial-diff-review');
const { flushCandidateShadows } = await import('./candidate-shadow-run');
const { jurorIsRested, recordJurorOutcome } = await import('../juror-call');
const { __resetCooldowns, listActiveCooldowns } = await import('../../../ai/provider-cooldown');
const { CodexCliUnavailableError } = await import('../../../../utils/ai-client/cli-errors');

const ENV = [
  'RAPITAS_CANDIDATE_SHADOW_RATE',
  'RAPITAS_CANDIDATE_SHADOW_DAILY_CAP',
  'RAPITAS_CANDIDATE_SHADOW_CANDIDATES',
] as const;
function enable(candidates = `codex:${CANDIDATE}`, rate = '1', cap = '20'): void {
  process.env.RAPITAS_CANDIDATE_SHADOW_RATE = rate;
  process.env.RAPITAS_CANDIDATE_SHADOW_DAILY_CAP = cap;
  process.env.RAPITAS_CANDIDATE_SHADOW_CANDIDATES = candidates;
}
async function review(taskId = 7, suppressEventLog = false) {
  const result = await reviewDiffAdversarially({ taskId, worktreePath: '/wt', suppressEventLog });
  await flushCandidateShadows();
  return result;
}
const at = (filename: string): DiffFile => ({ ...CODE[0]!, filename });
const calls = () => sendAIMessage.mock.calls.map((c) => c[0]);
const candidateCalls = () => calls().filter((c) => c.model === CANDIDATE);
const recorded = () =>
  appendEvent.mock.calls.map((c) => c[0]).filter((e) => e.eventType === 'candidate_shadow');

beforeEach(() => {
  diffFiles = CODE;
  currentAnswer = reply('pass');
  candidateAnswer = reply('pass');
  candidateError = null;
  candidateGate = null;
  delete process.env.RAPITAS_ADVERSARIAL_JUROR_TIMEOUT_MS;
  candidateWriteError = null;
  executorModel = 'claude-opus-5-5';
  auxMode = 'cli';
  sendAIMessage.mockClear();
  appendEvent.mockClear();
  recordReviewCost.mockClear();
  resetJurorHealth();
  reservations = [];
  currentError = null;
  splitReviewers = false;
  __resetCooldowns();
  for (const key of ENV) delete process.env[key];
});
afterAll(() => {
  for (const key of ENV) delete process.env[key];
});

const seatsOf = (r: Awaited<ReturnType<typeof review>>) =>
  r.seats?.map((x) => [x.seatId, x.provider, x.model]);

describe('本番の判定は今のまま', () => {
  it('同じ入力で候補を起動しても本番を待たせない', async () => {
    enable();
    let release = () => {};
    candidateGate = new Promise<void>((resolve) => (release = resolve));
    candidateAnswer = reply('fail', [finding('受入基準1', 'candidate only')]);
    const result = await reviewDiffAdversarially({ taskId: 7, worktreePath: '/wt' });
    expect(result.verdict).toBe('pass');
    expect(recorded()).toEqual([]);
    release();
    await flushCandidateShadows();
    expect(recorded()).toHaveLength(2);
    expect(candidateCalls()).toHaveLength(2);
    const inputs = new Set(calls().map((c) => `${c.systemPrompt}\n${c.messages[0]!.content}`));
    expect(inputs.size).toBe(1);
    expect(candidateCalls()[0]!.cliRoute).toBe('codex');
  });

  it.each([
    ['認証', 'Codex CLI failed: Not logged in. Run codex login.'],
    ['利用枠', "Codex CLI failed: You've hit your usage limit."],
  ])('候補だけの認証・利用枠エラー後も本番席とholdが同じ（%s）', async (_kind, message) => {
    splitReviewers = true;
    const before = await review(1);
    expect(before.verdict).toBe('hold');
    enable();
    candidateError = new CodexCliUnavailableError(message);
    const during = await review(2);
    for (const key of ENV) delete process.env[key];
    const after = await review(3);
    expect(candidateCalls().length).toBeGreaterThan(0);
    expect(listActiveCooldowns()).toEqual([]);
    expect([during.verdict, after.verdict]).toEqual(['hold', 'hold']);
    expect(seatsOf(after)).toEqual(seatsOf(before));
    expect(recorded()).toEqual([]);
  });

  it('本番の席の認証エラーは従来どおりクールダウンになる', async () => {
    enable();
    currentError = {
      model: 'gpt-6-astra',
      error: new CodexCliUnavailableError('Codex CLI failed: Not logged in. Run codex login.'),
    };
    await review(1);
    expect(listActiveCooldowns().map((c) => c.provider)).toEqual(['openai']);
  });

  it('候補の連続タイムアウトと遅い成功が本番休止を変えない', async () => {
    enable();
    process.env.RAPITAS_ADVERSARIAL_JUROR_TIMEOUT_MS = '20';
    let release = () => {};
    candidateGate = new Promise<void>((resolve) => (release = resolve));
    const label = `candidate:codex:${CANDIDATE}`;
    const verdicts = [];
    for (const id of [1, 2, 3]) verdicts.push((await review(id)).verdict);
    expect(verdicts).toEqual(['pass', 'pass', 'pass']);
    expect(jurorIsRested(label, Date.now())).toBe(false);
    // The calls that already timed out now succeed: a history written in the
    // meantime is not cleared and nothing is recorded for them.
    for (let i = 0; i < 3; i += 1) recordJurorOutcome(label, true, Date.now());
    release();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(jurorIsRested(label, Date.now())).toBe(true);
    expect(recorded()).toEqual([]);
    // Nor does a candidate read it: a rested label is still asked.
    candidateGate = null;
    delete process.env.RAPITAS_ADVERSARIAL_JUROR_TIMEOUT_MS;
    await review(4);
    expect(recorded()).toHaveLength(2);
    expect(jurorIsRested(label, Date.now())).toBe(true);
  });

  it('候補が失敗しても本番の判定は同じで、記録もしない', async () => {
    enable();
    candidateError = new Error('boom');
    currentAnswer = reply('fail', [finding('受入基準1', 'broken')]);
    expect((await review()).verdict).toBe('fail');
    expect(recorded()).toEqual([]);
  });
});

describe('記録', () => {
  it('タスク・役割・両判定・一致・片方だけの指摘・時間・トークンが入り、本文は入らない', async () => {
    enable();
    currentAnswer = reply('fail', [
      finding('受入基準1', 'shared'),
      finding('受入基準2', 'CURRENTSUMMARY'),
    ]);
    candidateAnswer = reply('fail', [
      finding('受入基準1', 'shared too'),
      finding('受入基準3', 'CANDIDATESUMMARY'),
      finding(undefined, 'no criterion'),
    ]);
    await review(7);
    const rows = recorded().map((e) => e.payload);
    expect(rows.map((r) => r.role)).toEqual(['reviewer-1', 'reviewer-2']);
    expect(rows[0]).toMatchObject({
      taskId: 7,
      candidateKey: `codex:${CANDIDATE}`,
      currentVerdict: 'fail',
      candidateVerdict: 'fail',
      match: true,
      uncriteriaCount: { candidate: 1, current: 0 },
      currentTokens: 222,
      candidateTokens: 111,
    });
    expect((rows[0]!.candidateOnlyHashes as string[]).length).toBe(1);
    expect((rows[0]!.currentOnlyHashes as string[]).length).toBe(1);
    expect(typeof rows[0]!.currentDurationMs).toBe('number');
    expect(typeof rows[0]!.candidateDurationMs).toBe('number');
    const stored = JSON.stringify(rows);
    for (const leak of ['SECRETLINE', 'services/a.ts', 'SUMMARY', '受入基準']) {
      expect(stored).not.toContain(leak);
    }
    // The candidate's usage stays on the comparison, off the task's cost record.
    expect(recordReviewCost.mock.calls.some((c) => c[0].jurors[0]?.model === CANDIDATE)).toBe(
      false,
    );
    expect(typeof rows[0]!.reservationId).toBe('string');
  });

  it('候補の回答が読めなければ unknown で記録し、一致は null', async () => {
    enable();
    candidateAnswer = 'not json';
    await review();
    expect(recorded()[0]!.payload).toMatchObject({ candidateVerdict: 'unknown', match: null });
  });
});

describe('走らせない', () => {
  it('無設定と比較不能データで起動・達成しない', async () => {
    await review();
    expect(candidateCalls()).toEqual([]);
    expect(reservations).toEqual([]);
    enable();
    candidateAnswer = 'not json';
    await review(8);
    expect(recorded().map((e) => e.payload.match)).toEqual([null, null]);
  });

  it('候補だけ設定しても割合が既定の 0 なら走らない', async () => {
    process.env.RAPITAS_CANDIDATE_SHADOW_CANDIDATES = `codex:${CANDIDATE}`;
    await review();
    expect(candidateCalls()).toEqual([]);
  });

  it('候補レビューの実入口で上限と比較行を確認する', async () => {
    enable(`codex:${CANDIDATE}`, '1', '1');
    await review(1);
    await review(2);
    expect(candidateCalls()).toHaveLength(2);
    expect(recorded().map((e) => e.payload.taskId)).toEqual([1, 1]);
  });

  it('記録の書き込みに失敗しても、上限には数えたまま', async () => {
    enable(`codex:${CANDIDATE}`, '1', '1');
    candidateWriteError = new Error('disk full');
    expect((await review(1)).verdict).toBe('pass');
    await review(2);
    expect(candidateCalls()).toHaveLength(2);
  });

  it.each([
    ['Windows 区切りの保護パス', () => (diffFiles = [at('services\\agents\\verification\\x.ts')])],
    ['秘密のファイル名', () => (diffFiles = [...CODE, at('config/.env')])],
    [
      '秘密らしい文字列を含む入力',
      // Built at run time so the repository holds nothing token-shaped.
      () => (diffFiles = [{ ...CODE[0]!, patch: `-const t = '${'ghp_' + 'a'.repeat(36)}';` }]),
    ],
    ['未対応の経路だけ', () => (process.env.RAPITAS_CANDIDATE_SHADOW_CANDIDATES = 'gemini:pro')],
  ])('保護パス・秘密・未対応経路を送信しない（%s）', async (_label, arrange) => {
    enable();
    arrange();
    await review();
    expect(candidateCalls()).toEqual([]);
    expect(reservations).toEqual([]);
  });

  it.each([
    ['実装と同じ会社', () => (executorModel = 'gpt-6.1-sol')],
    ['実装の会社が分からない', () => (executorModel = 'mystery-model')],
    [
      '保護されたファイルを含む差分',
      () => (diffFiles = [...CODE, { ...CODE[0]!, filename: 'AGENTS.md' }]),
    ],
    ['CLI でないモード', () => (auxMode = 'api')],
  ])('%sでは走らない', async (_label, arrange) => {
    enable();
    arrange();
    await review();
    expect(candidateCalls()).toEqual([]);
    expect(recorded()).toEqual([]);
  });

  it('経路の無い候補は飛ばし、ほかの候補は走る', async () => {
    enable(`gemini:gemini-pro,codex:${CANDIDATE}`);
    await review();
    expect(new Set(recorded().map((e) => e.payload.candidateKey))).toEqual(
      new Set([`codex:${CANDIDATE}`]),
    );
  });

  it('ドライラン（suppressEventLog）では走らない', async () => {
    enable();
    await review(7, true);
    expect(candidateCalls()).toEqual([]);
  });
});
