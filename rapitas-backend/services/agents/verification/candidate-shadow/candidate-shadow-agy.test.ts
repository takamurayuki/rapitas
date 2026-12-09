/**
 * candidate-shadow-agy.test
 *
 * The Antigravity candidate driven through the real review entry point: what is
 * recorded for it, that it is never called unless configured, and that every
 * way it can fail is recorded without touching the verdict. Its calls go to the
 * real callAgyCli with a fake process runner; the rest of the infrastructure is
 * mocked at the module boundary.
 */
import { describe, it, expect, mock, beforeEach, afterAll } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

mock.module('../../../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));
mock.module('../../orchestrator/git-operations/core/diff-structured', () => ({
  getDiff: mock(async () => [{ filename: 'services/a.ts', status: 'modified', patch: '+line' }]),
}));

const MODEL = 'gemini-4-hydrogen-medium';
const KEY = `agy:${MODEL}`;
const reply = (verdict: 'pass' | 'fail') =>
  JSON.stringify({ verdict, severity: verdict === 'fail' ? 80 : 0, reasons: [], findings: [] });

const { callAgyCli } = await import('../../../../utils/ai-client/agy-cli-provider');
type Deps = NonNullable<Parameters<typeof callAgyCli>[3]>;
type Launch = Parameters<NonNullable<Deps['run']>>[0];

const sandbox = mkdtempSync(join(tmpdir(), 'rapitas-agy-shadow-'));
afterAll(() => rmSync(sandbox, { recursive: true, force: true }));

const lines = (...events: unknown[]) => events.map((e) => JSON.stringify(e)).join('\n');
const finished = (response: string, status = 'SUCCESS') => ({
  event: 'result',
  result: { status, response, usage: { total_tokens: 99 } },
});
const mainReply = { code: 0, stdout: lines(finished(reply('pass'))), stderr: '' };
let main: () => Promise<{ code: number; stdout: string; stderr: string }> = async () => mainReply;
let overrides: Partial<Deps> = {};
let launches = 0;
const refused = { error: { type: 'denied' } };
/** How the canary read (step 1) is reported, one event per entry. */
let canaryEnds: Array<Record<string, unknown>> = [refused];
async function fakeRun(p: Launch) {
  launches += 1;
  if (!p.env.GEMINI_API_KEY) return { code: 1, stdout: '', stderr: 'GEMINI_API_KEY is not set' };
  if (!existsSync(join(p.cwd, 'canary.txt'))) return main();
  const reads = canaryEnds.map((end) => ({
    event: 'step_update',
    step_update: {
      step_index: 1,
      step_type: 'tool',
      tool_info: { parameters: { Path: 'canary.txt' }, ...end },
    },
  }));
  const init = { event: 'init', init: { cwd: p.cwd, permission_mode: 'strict' } };
  return { code: 0, stdout: lines(init, ...reads, finished('denied')), stderr: '' };
}

type Sent = {
  model: string;
  cliRoute?: string;
  systemPrompt?: string;
  messages: Array<{ role: 'user'; content: string }>;
};
let currentVerdict: 'pass' | 'fail' = 'pass';
const sendAIMessage = mock(async (o: Sent) => {
  if (o.cliRoute !== 'agy') return { content: reply(currentVerdict), tokensUsed: 1 };
  return callAgyCli(o.model, o.messages, o.systemPrompt, {
    getApiKey: async () => 'AIzaDUMMY00000',
    which: () => '/fake/agy',
    userSettingsPath: () => join(sandbox, 'no-settings.json'),
    makeRoot: () => mkdtemp(join(sandbox, 'call-')),
    run: fakeRun,
    ...overrides,
  });
});
mock.module('../../../../utils/ai-client', () => ({
  sendAIMessage,
  getAuxAiMode: () => 'cli',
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

type Stored = { id: number; eventType: string; actorId: string | null; payload: string };
let events: Stored[] = [];
const store = (eventType: string, actorId: string | null, payload: string) => {
  events.push({ id: events.length + 1, eventType, actorId, payload });
  return { id: events.length };
};
mock.module('../../../memory/timeline', () => ({
  appendEvent: mock(async (e: { eventType: string; payload: Record<string, unknown> }) =>
    store(e.eventType, null, JSON.stringify(e.payload)),
  ),
  queryEvents: mock(async () => ({ events: [], total: 0 })),
}));
mock.module('../review-cost-record', () => ({ recordReviewCost: mock(async () => 0) }));
mock.module('../../../observability/decision-trace', () => ({ recordDecision: async () => {} }));
mock.module('../../../workflow/verifier-tier-relief/relief-ledger', () => ({
  loadProblems: mock(async () => []),
}));
type Query = { where: { eventType: string; id?: { gt: number } } };
const matching = (q: Query) =>
  events.filter((e) => e.eventType === q.where.eventType && e.id > (q.where.id?.gt ?? 0));
mock.module('../../../../config/database', () => ({
  prisma: {
    agentExecution: {
      findFirst: mock(async () => null),
      findMany: mock(async () => [{ modelName: 'claude-opus-5-5' }]),
    },
    agentExecutionConfig: { findUnique: mock(async () => null) },
    task: { findUnique: mock(async () => ({ title: 'Task', acceptanceCriteria: null })) },
    timelineEvent: {
      findMany: mock(async (q: Query) => matching(q)),
      findFirst: mock(async (q: Query) => matching(q).at(-1) ?? null),
      create: mock(async (q: { data: Omit<Stored, 'id'> }) =>
        store(q.data.eventType, q.data.actorId, q.data.payload),
      ),
    },
    $transaction: async (op: (tx: unknown) => unknown) =>
      op((await import('../../../../config/database')).prisma),
  },
}));

const { reviewDiffAdversarially, resetJurorHealth } = await import('../adversarial-diff-review');
const { flushCandidateShadows } = await import('./candidate-shadow-run');
const { loadCandidateSummaries } = await import('./candidate-shadow-ledger');

const ENV = [
  'RAPITAS_CANDIDATE_SHADOW_RATE',
  'RAPITAS_CANDIDATE_SHADOW_CANDIDATES',
  'RAPITAS_ADVERSARIAL_JUROR_TIMEOUT_MS',
] as const;
function enable(candidates = KEY): void {
  process.env.RAPITAS_CANDIDATE_SHADOW_RATE = '1';
  process.env.RAPITAS_CANDIDATE_SHADOW_CANDIDATES = candidates;
}
async function review(taskId = 7) {
  const result = await reviewDiffAdversarially({ taskId, worktreePath: '/wt' });
  await flushCandidateShadows();
  return result;
}
const rows = () =>
  events
    .filter((e) => e.eventType === 'candidate_shadow' && e.actorId === null)
    .map((e) => JSON.parse(e.payload) as Record<string, unknown>);
const agyCalls = () => sendAIMessage.mock.calls.filter((c) => c[0].cliRoute === 'agy');

beforeEach(() => {
  for (const key of ENV) delete process.env[key];
  events = [];
  launches = 0;
  overrides = {};
  canaryEnds = [refused];
  currentVerdict = 'pass';
  main = async () => mainReply;
  sendAIMessage.mockClear();
  resetJurorHealth();
});
afterAll(() => {
  for (const key of ENV) delete process.env[key];
});

describe('the configured Antigravity candidate', () => {
  it('records vendor google and the configured model', async () => {
    enable();
    await review();
    expect(agyCalls()).toHaveLength(2);
    expect(agyCalls()[0]![0].model).toBe(MODEL);
    expect(rows()).toHaveLength(2);
    for (const row of rows()) {
      expect(row).toMatchObject({
        vendor: 'google',
        model: MODEL,
        candidateKey: KEY,
        candidateVerdict: 'pass',
        match: true,
        candidateTokens: 99,
      });
    }
  });

  it.each([
    ['no candidate setting', undefined],
    ['only another route', 'codex:gpt-9-candidate'],
  ])('never calls agy when not configured (%s)', async (_label, candidates) => {
    if (candidates) enable(candidates);
    else process.env.RAPITAS_CANDIDATE_SHADOW_RATE = '1';
    await review();
    expect(agyCalls()).toEqual([]);
    expect(launches).toBe(0);
    expect(rows().filter((r) => r.vendor === 'google')).toEqual([]);
  });
});

describe('a failing Antigravity candidate', () => {
  it.each<[string, () => void]>([
    ['the CLI is not installed', () => (overrides = { which: () => null })],
    ['there is no API key', () => (overrides = { getApiKey: async () => null })],
    ['the CLI exits non-zero', () => (main = async () => ({ ...mainReply, code: 1 }))],
    [
      'status is ERROR',
      () => (main = async () => ({ ...mainReply, stdout: lines(finished('x', 'ERROR')) })),
    ],
    [
      'the response is empty',
      () => (main = async () => ({ ...mainReply, stdout: lines(finished('')) })),
    ],
    [
      'the runner times out',
      () =>
        (main = async () => {
          throw new Error('Codex CLI timed out after 1ms');
        }),
    ],
    [
      'the canary read fails with an I/O error',
      () => (canaryEnds = [{ error: { type: 'io_error' } }]),
    ],
    ['the refused read then succeeds', () => (canaryEnds = [refused, { output: 'ok' }])],
  ])('records a failure and leaves the verdict unchanged (%s)', async (_label, arrange) => {
    currentVerdict = 'fail';
    const baseline = await review(1);
    events = [];
    enable();
    arrange();
    const result = await review(2);
    expect(result.verdict).toBe(baseline.verdict);
    expect(rows().map((r) => r.role)).toEqual(['reviewer-1', 'reviewer-2']);
    for (const row of rows()) {
      expect(row).toMatchObject({
        kind: 'failure',
        taskId: 2,
        vendor: 'google',
        model: MODEL,
        candidateKey: KEY,
        reason: 'error',
      });
      expect(typeof row.diffFingerprint).toBe('string');
      expect(typeof row.reservationId).toBe('string');
    }
  });

  it('records a timeout of the juror cap as a timeout', async () => {
    enable();
    process.env.RAPITAS_ADVERSARIAL_JUROR_TIMEOUT_MS = '20';
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    main = async () => {
      await gate;
      return mainReply;
    };
    expect((await review()).verdict).toBe('pass');
    release();
    expect(rows().map((r) => r.reason)).toEqual(['timeout', 'timeout']);
  });

  it('a failure row does not hide a later comparison', async () => {
    enable();
    overrides = { which: () => null };
    await review();
    expect((await loadCandidateSummaries())[0]).toMatchObject({ count: 0, unknown: 0 });
    overrides = {};
    await review();
    expect(rows()).toHaveLength(4);
    expect((await loadCandidateSummaries())[0]).toMatchObject({
      candidateKey: KEY,
      count: 2,
      matched: 2,
      unknown: 0,
    });
  });
});
