/**
 * adversarial-diff-review.test
 *
 * Unit tests for the independent judge: the pure prompt builder + verdict
 * parser, the enable/disable flag, and the orchestration function's fail-open
 * branches / cross-provider judge selection. All heavy infrastructure (git
 * diff, AI client, prisma, workflow file reads, logger) is mocked at the
 * module boundary BEFORE the module under test is imported, so importing this
 * file never reaches the real database (config/database eagerly connects on
 * import if not mocked first).
 */
import { describe, it, expect, mock, beforeEach, afterEach } from 'bun:test';
// Pure (node:crypto only), safe to import before the mocks below.
import { fingerprintDiff } from './review-diff-fingerprint';

const getDiff = mock(() =>
  Promise.resolve([{ filename: 'a.ts', status: 'M', additions: 1, deletions: 0, patch: '+line' }]),
);
const sendAIMessage = mock(() =>
  Promise.resolve({ content: '{"verdict":"pass","severity":0,"reasons":[]}' }),
);
const resolveWorkflowDir = mock(() => Promise.resolve({ dir: '/wf/1' }));
const readWorkflowFile = mock(() => Promise.resolve('plan content'));
const agentExecutionFindFirst = mock(() => Promise.resolve(null));
const taskFindUnique = mock(() => Promise.resolve({ title: 'Task', acceptanceCriteria: null }));
const agentExecutionConfigFindUnique = mock(() => Promise.resolve(null));
const appendEventMock = mock(() => Promise.resolve({ id: 1 }));

mock.module('../orchestrator/git-operations/core/diff-structured', () => ({ getDiff }));
let auxMode: 'api' | 'cli' = 'api';
mock.module('../../../utils/ai-client', () => ({ sendAIMessage, getAuxAiMode: () => auxMode }));
// The host's configured vendors (configured-vendors.ts reads API keys and probes
// the Claude CLI): fixed here so the seats do not depend on this machine.
mock.module('../../ai/model-tier-table/configured-vendors', () => ({
  resolveConfiguredVendors: async (mode: string) => ({
    configured: mode === 'cli' ? ['anthropic'] : ['anthropic', 'google', 'openai'],
    unconfigured: [],
  }),
}));
mock.module('../../workflow/workflow-file-utils', () => ({ resolveWorkflowDir, readWorkflowFile }));
const queryEventsMock = mock(async (_o: unknown) => ({ events: [] as unknown[], total: 0 }));
mock.module('../../memory/timeline', () => ({
  appendEvent: appendEventMock,
  queryEvents: queryEventsMock,
}));
const recordReviewCostMock = mock(async (_p: unknown) => 0);
mock.module('./review-cost-record', () => ({ recordReviewCost: recordReviewCostMock }));
mock.module('../../../config/database', () => ({
  prisma: {
    agentExecution: {
      findFirst: agentExecutionFindFirst,
      findMany: mock(() => Promise.resolve([{ modelName: 'claude-sonnet-5-5' }])), // executor
    },
    agentExecutionConfig: { findUnique: agentExecutionConfigFindUnique },
    task: { findUnique: taskFindUnique },
    timelineEvent: { findMany: async () => [] }, // no earlier review of the task
  },
}));
mock.module('../../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));

const {
  buildDiffReviewPrompt,
  parseReviewVerdict,
  isAdversarialReviewEnabled,
  reviewDiffAdversarially,
  jurorIsRested,
  recordJurorOutcome,
  resetJurorHealth,
  JUROR_TIMEOUT_STRIKES,
  JUROR_COOLOFF_MS,
} = await import('./adversarial-diff-review');

/** A juror reply that fails with one evidenced major finding. */
const FAIL_REPLY = (severity: number, summary: string) =>
  JSON.stringify({
    verdict: 'fail',
    severity,
    findings: [{ severity: 'major', summary, evidence: 'a.ts:1' }],
  });

describe('buildDiffReviewPrompt', () => {
  it('embeds task title, plan, acceptance criteria, and diff text', () => {
    const prompt = buildDiffReviewPrompt({
      taskTitle: 'Fix the login bug',
      planContent: 'Edit `src/login.ts` to validate the token.',
      acceptanceCriteria: ['Login rejects expired tokens', 'Existing tests still pass'],
      diffText: '--- a/src/login.ts\n+++ b/src/login.ts\n+if (expired) throw new Error();',
    });
    expect(prompt).toContain('Fix the login bug');
    expect(prompt).toContain('src/login.ts');
    expect(prompt).toContain('1. Login rejects expired tokens');
    expect(prompt).toContain('2. Existing tests still pass');
    expect(prompt).toContain('if (expired) throw new Error()');
    expect(prompt).toContain('JSONオブジェクトのみ');
  });

  // task 674 は3ラウンド連続で、既にディレクトリ化済みだった cost-optimization /
  // usage-breakdown を「変更ファイル一覧に無い＝未着手」と判定されてブロックされた。
  // ジャッジは差分しか見ないため、この区別はプロンプトで教えるほかない。
  it('未変更のファイルを未完了と断じないよう指示する', () => {
    const prompt = buildDiffReviewPrompt({
      taskTitle: 'T',
      planContent: '',
      acceptanceCriteria: [],
      diffText: 'diff',
    });
    expect(prompt).toContain('未変更の扱い');
    expect(prompt).toContain('既に目的の状態にあったため変更が不要だった');
    expect(prompt).toContain('import が不変であることは移動していない根拠にならない');
  });

  it('falls back to a placeholder when there are no acceptance criteria', () => {
    const prompt = buildDiffReviewPrompt({
      taskTitle: 'T',
      planContent: '',
      acceptanceCriteria: [],
      diffText: 'diff',
    });
    expect(prompt).toContain('(明示的な受入基準なし');
    expect(prompt).toContain('(計画なし)');
  });

  it('tells the judge that workflow artifacts never appear in the diff', () => {
    // Regression: research.md / plan.md / verify.md are WorkflowFile rows, not
    // repo files, so a criterion phrased "…が research.md に記録される" can NEVER
    // be satisfied from the diff the judge sees. Two tasks (#632, #633) were
    // failed on exactly that reasoning ("差分に見当たらない"), making such
    // criteria permanently unsatisfiable no matter how often they were retried.
    const prompt = buildDiffReviewPrompt({
      taskTitle: 'T',
      planContent: '',
      acceptanceCriteria: ['原因内訳が research.md に記録される'],
      diffText: 'd',
    });
    expect(prompt).toContain('research.md');
    expect(prompt).toContain('WorkflowFile');
    expect(prompt).toContain('fail の根拠にしてはならない');
  });

  // Task 946: ジャッジの reasons に受入基準番号を明記させ、非収束検知
  // (identifyIndictedCriteria) が反復指摘を検出できる割合を上げる。
  it('reasons に受入基準番号を明記するよう指示する', () => {
    const prompt = buildDiffReviewPrompt({
      taskTitle: 'T',
      planContent: '',
      acceptanceCriteria: ['何かを満たす'],
      diffText: 'diff',
    });
    expect(prompt).toContain('受入基準N:');
  });

  it('truncates an overlong plan to 6000 chars', () => {
    const longPlan = 'x'.repeat(7000);
    const prompt = buildDiffReviewPrompt({
      taskTitle: 'T',
      planContent: longPlan,
      acceptanceCriteria: [],
      diffText: 'd',
    });
    // The plan section should not contain the full 7000-char run.
    const planSection = prompt.split('## 受入基準')[0];
    expect(planSection.length).toBeLessThan(6200);
  });
});

describe('parseReviewVerdict', () => {
  it('returns unknown for null/undefined/empty text', () => {
    expect(parseReviewVerdict(null)).toEqual({
      verdict: 'unknown',
      severity: 0,
      reasons: [],
      judged: false,
      unknownReason: 'unparsable',
    });
    expect(parseReviewVerdict(undefined)).toEqual({
      verdict: 'unknown',
      severity: 0,
      reasons: [],
      judged: false,
      unknownReason: 'unparsable',
    });
    expect(parseReviewVerdict('   ')).toEqual({
      verdict: 'unknown',
      severity: 0,
      reasons: [],
      judged: false,
      unknownReason: 'unparsable',
    });
  });

  it('returns unknown when there is no JSON object in the text', () => {
    expect(parseReviewVerdict('no braces here')).toEqual({
      verdict: 'unknown',
      severity: 0,
      reasons: [],
      judged: false,
      unknownReason: 'unparsable',
    });
  });

  it('returns unknown for an unbalanced/unterminated object', () => {
    expect(parseReviewVerdict('{"verdict":"fail"').judged).toBe(false);
  });

  it('returns unknown for malformed JSON inside balanced braces', () => {
    expect(parseReviewVerdict('{"verdict": fail, oops}').verdict).toBe('unknown');
  });

  it('parses a clean pass verdict', () => {
    const r = parseReviewVerdict('{"verdict":"pass","severity":0,"reasons":[]}');
    expect(r).toEqual({ verdict: 'pass', severity: 0, reasons: [], judged: true });
  });

  // A fail now has to cite an evidenced blocker/major in `findings` (the
  // integration policy's "根拠必須"); the helper builds that shape.
  const evidencedFail = (extra: Record<string, unknown> = {}, summary = 'missing edge case') =>
    JSON.stringify({
      verdict: 'fail',
      findings: [{ severity: 'major', summary, evidence: 'src/a.ts:12' }],
      ...extra,
    });

  it('parses a clean fail verdict with an evidenced finding', () => {
    const r = parseReviewVerdict(evidencedFail({ severity: 65 }, 'missing edge case handling'));
    expect(r.verdict).toBe('fail');
    expect(r.severity).toBe(65);
    expect(r.reasons).toEqual(['[major] missing edge case handling（根拠: src/a.ts:12）']);
    expect(r.findings?.[0]).toMatchObject({ severity: 'major', gating: true });
    expect(r.judged).toBe(true);
  });

  it('treats an old reasons-only fail (no findings, no evidence) as unparsable, not a vote', () => {
    const r = parseReviewVerdict(
      '{"verdict":"fail","severity":65,"reasons":["missing edge case handling"]}',
    );
    expect(r.verdict).toBe('unknown');
    expect(r.unknownReason).toBe('unparsable');
    expect(r.judged).toBe(false);
  });

  it('tolerates prose/code-fences around the JSON object', () => {
    const text =
      'Here is my review:\n```json\n{"verdict":"pass","severity":0,"reasons":[]}\n```\nDone.';
    const r = parseReviewVerdict(text);
    expect(r.verdict).toBe('pass');
  });

  it('is case-insensitive on the verdict field', () => {
    expect(parseReviewVerdict(evidencedFail({ verdict: 'FAIL' })).verdict).toBe('fail');
    expect(parseReviewVerdict('{"verdict":"Pass"}').verdict).toBe('pass');
  });

  it('treats an unrecognized verdict string as unknown', () => {
    const r = parseReviewVerdict('{"verdict":"maybe","severity":10}');
    expect(r.verdict).toBe('unknown');
    expect(r.judged).toBe(false);
  });

  it('derives severity from the gating finding when the juror gives none', () => {
    expect(parseReviewVerdict(evidencedFail()).severity).toBe(70);
    const blocker = JSON.stringify({
      verdict: 'fail',
      findings: [{ severity: 'blocker', summary: 'x', evidence: 'a.ts:1' }],
    });
    expect(parseReviewVerdict(blocker).severity).toBe(90);
  });

  it('defaults severity to 0 for a pass with no numeric severity', () => {
    expect(parseReviewVerdict('{"verdict":"pass"}').severity).toBe(0);
  });

  it('clamps severity into [0, 100]', () => {
    expect(parseReviewVerdict(evidencedFail({ severity: 500 })).severity).toBe(100);
    expect(parseReviewVerdict(evidencedFail({ severity: -50 })).severity).toBe(0);
  });

  it('filters non-string reasons and caps the list at 10 (pass shape)', () => {
    const reasons = [...Array(15)].map((_, i) => `reason-${i}`);
    const r = parseReviewVerdict(
      JSON.stringify({ verdict: 'pass', severity: 0, reasons: [1, null, ...reasons] }),
    );
    expect(r.reasons).toHaveLength(10);
    expect(r.reasons[0]).toBe('reason-0');
  });

  it('defaults reasons to [] when the field is missing or not an array', () => {
    expect(parseReviewVerdict('{"verdict":"pass","reasons":"oops"}').reasons).toEqual([]);
    expect(parseReviewVerdict('{"verdict":"pass"}').reasons).toEqual([]);
  });

  it('extracts the first balanced object even with nested braces before it closes', () => {
    const r = parseReviewVerdict(evidencedFail({ severity: 30 }, 'uses {curly} in a string'));
    expect(r.verdict).toBe('fail');
    expect(r.reasons[0]).toContain('{curly}');
  });
});

describe('isAdversarialReviewEnabled', () => {
  const ENV_KEY = 'RAPITAS_ADVERSARIAL_REVIEW';
  const original = process.env[ENV_KEY];

  afterEach(() => {
    if (original === undefined) delete process.env[ENV_KEY];
    else process.env[ENV_KEY] = original;
  });

  it('is enabled by default (unset)', () => {
    delete process.env[ENV_KEY];
    expect(isAdversarialReviewEnabled()).toBe(true);
  });

  it.each(['0', 'false', 'off'])('is disabled for %s', (v) => {
    process.env[ENV_KEY] = v;
    expect(isAdversarialReviewEnabled()).toBe(false);
  });

  it('is enabled for any other value', () => {
    process.env[ENV_KEY] = 'yes-please';
    expect(isAdversarialReviewEnabled()).toBe(true);
  });
});

describe('reviewDiffAdversarially', () => {
  it('CLI mode holds high-risk work for a human when both reviewer seats are unavailable', async () => {
    auxMode = 'cli';
    taskFindUnique.mockResolvedValue({
      title: 'Change login password validation',
      acceptanceCriteria: null,
    });
    sendAIMessage.mockRejectedValue(new Error('Claude unavailable'));
    try {
      const result = await reviewDiffAdversarially({ taskId: 1, worktreePath: '/wt' });
      // NOTE: was a synthetic 'fail' (bounce to the implementer for a diff
      // nobody judged); now the task is held for a human decision.
      expect(result.verdict).toBe('hold');
      expect(result.judged).toBe(false);
      expect(result.awaitingHuman?.reason).toBe('jury_unavailable_high_risk');
      // Both reviewer seats are tried before the change is held; the verifier
      // is only asked on a disagreement.
      expect(sendAIMessage).toHaveBeenCalledTimes(2);
    } finally {
      auxMode = 'api';
    }
  });

  it('CLI mode seats two blind reviewers (Opus / Sonnet) and asks no verifier when they agree', async () => {
    auxMode = 'cli';
    try {
      const result = await reviewDiffAdversarially({ taskId: 1, worktreePath: '/wt' });
      expect(result.verdict).toBe('pass');
      expect(result.form).toBe('two_seat');
      expect(sendAIMessage).toHaveBeenCalledTimes(2);
      const asked = (
        sendAIMessage.mock.calls as unknown as Array<
          [{ provider: string; model: string; messages: Array<{ content: string }> }]
        >
      ).map((c) => c[0]);
      expect(asked.every((a) => a.provider === 'claude')).toBe(true);
      // Resolved through the tier table (current Opus / Sonnet rows); the CLI
      // still starts them as the `opus` / `sonnet` aliases.
      expect(asked.map((a) => a.model)).toEqual(['claude-opus-5-5', 'claude-sonnet-5-5']);
      // Blind: both get the identical prompt, so neither sees the other's answer.
      expect(asked[0].messages[0].content).toBe(asked[1].messages[0].content);
      const event = (
        appendEventMock.mock.calls as unknown as Array<
          [{ payload: { jurors: Array<{ seatId?: string; role?: string; verdict: string }> } }]
        >
      ).at(-1)![0];
      expect(event.payload.jurors.map((j) => [j.seatId, j.role, j.verdict])).toEqual([
        ['reviewer-1', 'reviewer', 'pass'],
        ['reviewer-2', 'reviewer', 'pass'],
      ]);
    } finally {
      auxMode = 'api';
    }
  });

  it('asks the verifier only on a disagreement, and a refuted finding is dropped', async () => {
    auxMode = 'cli';
    sendAIMessage
      .mockResolvedValueOnce({ content: FAIL_REPLY(90, 'null 未処理') })
      .mockResolvedValueOnce({ content: '{"verdict":"pass","findings":[]}' })
      .mockResolvedValueOnce({
        content: '{"results":[{"index":1,"status":"refuted","note":"呼び出し元で除外済み"}]}',
      });
    try {
      const r = await reviewDiffAdversarially({ taskId: 1, worktreePath: '/wt' });
      expect(sendAIMessage).toHaveBeenCalledTimes(3);
      const verifierPrompt = (
        sendAIMessage.mock.calls as unknown as Array<[{ messages: Array<{ content: string }> }]>
      )[2][0].messages[0].content;
      expect(verifierPrompt).toContain('null 未処理');
      expect(r.verdict).toBe('pass');
      expect(r.findings?.[0]).toMatchObject({ seatId: 'reviewer-1', verification: 'refuted' });
      expect(r.seats?.map((s) => s.seatId)).toEqual(['reviewer-1', 'reviewer-2', 'verifier']);
    } finally {
      auxMode = 'api';
    }
  });
  beforeEach(() => {
    auxMode = 'api';
    getDiff.mockReset();
    sendAIMessage.mockReset();
    resolveWorkflowDir.mockReset();
    readWorkflowFile.mockReset();
    agentExecutionFindFirst.mockReset();
    taskFindUnique.mockReset();
    agentExecutionConfigFindUnique.mockReset();
    appendEventMock.mockReset();
    appendEventMock.mockResolvedValue({ id: 1 });
    queryEventsMock.mockReset();
    queryEventsMock.mockResolvedValue({ events: [], total: 0 });
    recordReviewCostMock.mockClear();
    getDiff.mockReset();
    getDiff.mockResolvedValue([
      { filename: 'a.ts', status: 'M', additions: 1, deletions: 0, patch: '+line' },
    ]);
    sendAIMessage.mockResolvedValue({ content: '{"verdict":"pass","severity":0,"reasons":[]}' });
    resolveWorkflowDir.mockResolvedValue({ dir: '/wf/1' });
    readWorkflowFile.mockResolvedValue('plan content');
    agentExecutionFindFirst.mockResolvedValue(null);
    taskFindUnique.mockResolvedValue({ title: 'Task', acceptanceCriteria: null });
    agentExecutionConfigFindUnique.mockResolvedValue(null);
    delete process.env.RAPITAS_ADVERSARIAL_REVIEW;
  });

  it('fails open (unknown, not judged) when disabled via env', async () => {
    process.env.RAPITAS_ADVERSARIAL_REVIEW = '0';
    const r = await reviewDiffAdversarially({ taskId: 1, worktreePath: '/wt' });
    expect(r).toEqual({
      verdict: 'unknown',
      severity: 0,
      reasons: [],
      judged: false,
      unknownReason: 'disabled',
    });
    expect(getDiff).not.toHaveBeenCalled();
  });

  it('fails open when there is no worktree path', async () => {
    const r = await reviewDiffAdversarially({ taskId: 1, worktreePath: null });
    expect(r.judged).toBe(false);
  });

  it('fails open when there is no diff at all (nothing to review)', async () => {
    // An empty file list is the only way diffText.trim() is empty — each mapped
    // entry always carries a non-blank "--- file (status, +a/-d)" header line
    // even when patch is ''.
    getDiff.mockResolvedValue([]);
    const r = await reviewDiffAdversarially({ taskId: 1, worktreePath: '/wt' });
    expect(r.judged).toBe(false);
    expect(sendAIMessage).not.toHaveBeenCalled();
  });

  it('returns a judged pass verdict on a normal successful call', async () => {
    const r = await reviewDiffAdversarially({ taskId: 1, worktreePath: '/wt' });
    // Every juror is queried independently in parallel (no early exit) — use
    // toMatchObject rather than toEqual so this doesn't hardcode the jurors[]
    // array's exact contents/order.
    expect(r).toMatchObject({ verdict: 'pass', severity: 0, reasons: [], judged: true });
    // Two reviewer seats; no verifier when they agree.
    expect(sendAIMessage).toHaveBeenCalledTimes(2);
  });

  it('fails open when every judge provider throws', async () => {
    sendAIMessage.mockRejectedValue(new Error('provider down'));
    const r = await reviewDiffAdversarially({ taskId: 1, worktreePath: '/wt' });
    expect(r).toMatchObject({ verdict: 'unknown', severity: 0, reasons: [], judged: false });
    // Both reviewer seats were attempted; low risk proceeds with the risk recorded.
    expect(sendAIMessage).toHaveBeenCalledTimes(2);
    expect(r.unavailableRisk).toMatchObject({ high: false });
  });

  it('a single answering reviewer cannot bounce work alone: its fail goes to the verifier', async () => {
    sendAIMessage
      .mockResolvedValueOnce({ content: 'not json at all' })
      .mockResolvedValueOnce({ content: FAIL_REPLY(90, 'bad') })
      .mockResolvedValueOnce({ content: '{"results":[{"index":1,"status":"holds"}]}' });
    const r = await reviewDiffAdversarially({ taskId: 1, worktreePath: '/wt' });
    expect(r.verdict).toBe('fail');
    expect(r.dispute).toMatchObject({ basis: 'single_reviewer', upheld: 1 });
    expect(sendAIMessage).toHaveBeenCalledTimes(3);
  });

  it('fails open when the diff-review pipeline throws unexpectedly', async () => {
    getDiff.mockRejectedValue(new Error('git blew up'));
    const r = await reviewDiffAdversarially({ taskId: 1, worktreePath: '/wt' });
    // 'error', not 'disabled': the gate was on and the pipeline broke. The
    // whole point of the field is that those two are not the same event.
    // Same evidence-based risk policy as an unavailable jury (low risk here).
    expect(r).toMatchObject({
      verdict: 'unknown',
      severity: 0,
      reasons: [],
      judged: false,
      unknownReason: 'error',
    });
    expect(r.unavailableRisk?.high).toBe(false);
  });

  it('holds a high-risk change for a human when the review pipeline throws', async () => {
    getDiff.mockRejectedValue(new Error('git blew up'));
    readWorkflowFile.mockImplementation((_id: number, type: string) =>
      Promise.resolve(type === 'research' ? '## リスク判定\nリスク: 高\n対象領域: 認証\n' : ''),
    );
    const r = await reviewDiffAdversarially({ taskId: 1, worktreePath: '/wt' });
    expect(r).toMatchObject({ verdict: 'hold', unknownReason: 'error' });
    expect(r.unavailableRisk?.source).toBe('research_verdict');
  });

  it('counts a wedged juror as unknown instead of holding the request open', async () => {
    // This review runs inside the saving agent's PUT request and sendAIMessage
    // has no deadline of its own, so one hung provider used to block it forever.
    process.env.RAPITAS_ADVERSARIAL_JUROR_TIMEOUT_MS = '30';
    sendAIMessage.mockImplementation(() => new Promise(() => {})); // never settles
    const started = Date.now();
    const r = await reviewDiffAdversarially({ taskId: 1, worktreePath: '/wt' });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(r).toMatchObject({ verdict: 'unknown', judged: false });
    delete process.env.RAPITAS_ADVERSARIAL_JUROR_TIMEOUT_MS;
  });

  it('still counts the jurors that DID answer when another one wedges', async () => {
    // The cap is per juror, so a single slow provider must not discard the
    // votes of the ones that returned in time.
    process.env.RAPITAS_ADVERSARIAL_JUROR_TIMEOUT_MS = '30';
    let call = 0;
    sendAIMessage.mockImplementation(() => {
      call++;
      return call === 1
        ? new Promise(() => {})
        : Promise.resolve({ content: FAIL_REPLY(80, 'boom') });
    });
    const r = await reviewDiffAdversarially({ taskId: 1, worktreePath: '/wt' });
    expect(r.judged).toBe(true);
    // Reviewer-1 wedged, reviewer-2 failed: one opinion, checked by the
    // verifier (which here answers with the fail JSON → unreadable → a human).
    expect(r.verdict).toBe('hold');
    expect(r.seats?.[0]).toMatchObject({ seatId: 'reviewer-1', unknownReason: 'timeout' });
    delete process.env.RAPITAS_ADVERSARIAL_JUROR_TIMEOUT_MS;
  });

  it('prefers task.theme.defaultBranch over AgentExecutionConfig.targetBranch as preferredBaseBranch', async () => {
    // Regression test for task 506/511: resolveBaseRef's develop→main→master
    // GUESS can land on a stale/divergent branch and pull unrelated
    // pre-existing commits into "this task's diff" — misread as scope creep
    // by the jury. task 511 additionally found AgentExecutionConfig is empty
    // for the entire autonomous pipeline, so theme.defaultBranch (populated
    // for every task) must be tried FIRST, not the config-only source.
    taskFindUnique.mockResolvedValue({ theme: { defaultBranch: 'release/1.2' } });
    await reviewDiffAdversarially({ taskId: 1, worktreePath: '/wt' });
    expect(getDiff).toHaveBeenCalledWith('/wt', undefined, 'release/1.2');
    // Short-circuits — AgentExecutionConfig is never even queried when the
    // theme already supplies a default branch.
    expect(agentExecutionConfigFindUnique).not.toHaveBeenCalled();
  });

  it('falls back to AgentExecutionConfig.targetBranch when the theme has no default branch', async () => {
    taskFindUnique.mockResolvedValue({ theme: null });
    agentExecutionConfigFindUnique.mockResolvedValue({ targetBranch: 'release/1.2' });
    await reviewDiffAdversarially({ taskId: 1, worktreePath: '/wt' });
    expect(getDiff).toHaveBeenCalledWith('/wt', undefined, 'release/1.2');
  });

  it('passes undefined preferredBaseBranch when neither theme nor AgentExecutionConfig provide one', async () => {
    taskFindUnique.mockResolvedValue({ theme: null });
    agentExecutionConfigFindUnique.mockResolvedValue(null);
    await reviewDiffAdversarially({ taskId: 1, worktreePath: '/wt' });
    expect(getDiff).toHaveBeenCalledWith('/wt', undefined, undefined);
  });

  // NOTE: "orders the implementer's own provider LAST" was removed with the
  // three-seat panel: seats are now roles with fixed tiers (jury-seats.ts), and
  // vendor-aware seat assignment is the next package's scope.

  it('records the adversarial_review timeline event by default (suppressEventLog omitted)', async () => {
    await reviewDiffAdversarially({ taskId: 1, worktreePath: '/wt' });
    expect(appendEventMock).toHaveBeenCalledTimes(1);
    expect(appendEventMock).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: 'adversarial_review' }),
    );
  });

  it('skips the adversarial_review timeline event when suppressEventLog is true (dry-run)', async () => {
    await reviewDiffAdversarially({ taskId: 1, worktreePath: '/wt', suppressEventLog: true });
    expect(appendEventMock).not.toHaveBeenCalled();
  });
});

describe('ジャッジの連続タイムアウトを短絡する', () => {
  // 実測 2026-08-28: adversarial ログ29件がすべてタイムアウト、うち26件が同一
  // プロバイダ。jurors は Promise.all なのでレビューは最も遅い1人を待つ。必ず
  // タイムアウトする相手を毎回120秒待って 'unknown' を受け取っていた。
  const NOW = 1_800_000_000_000;

  beforeEach(() => {
    resetJurorHealth();
  });

  it('規定回数に満たないタイムアウトでは休ませない', () => {
    for (let i = 0; i < JUROR_TIMEOUT_STRIKES - 1; i++) {
      recordJurorOutcome('chatgpt', true, NOW);
    }
    expect(jurorIsRested('chatgpt', NOW)).toBe(false);
  });

  it('規定回数の連続タイムアウトで休ませる', () => {
    for (let i = 0; i < JUROR_TIMEOUT_STRIKES; i++) {
      recordJurorOutcome('chatgpt', true, NOW);
    }
    expect(jurorIsRested('chatgpt', NOW)).toBe(true);
  });

  it('冷却期間を過ぎれば再び試す', () => {
    for (let i = 0; i < JUROR_TIMEOUT_STRIKES; i++) {
      recordJurorOutcome('chatgpt', true, NOW);
    }
    expect(jurorIsRested('chatgpt', NOW + JUROR_COOLOFF_MS + 1)).toBe(false);
  });

  it('1回でも応答すれば連続カウントを捨てる', () => {
    for (let i = 0; i < JUROR_TIMEOUT_STRIKES - 1; i++) {
      recordJurorOutcome('chatgpt', true, NOW);
    }
    recordJurorOutcome('chatgpt', false, NOW);
    recordJurorOutcome('chatgpt', true, NOW);
    expect(jurorIsRested('chatgpt', NOW)).toBe(false);
  });

  it('休ませるのは当該プロバイダだけ', () => {
    for (let i = 0; i < JUROR_TIMEOUT_STRIKES; i++) {
      recordJurorOutcome('chatgpt', true, NOW);
    }
    expect(jurorIsRested('claude', NOW)).toBe(false);
  });
});

describe('reviewDiffAdversarially — findings, inputs and cost (stage 1)', () => {
  beforeEach(() => {
    auxMode = 'cli';
    resetJurorHealth();
    sendAIMessage.mockReset();
    appendEventMock.mockClear();
    queryEventsMock.mockReset();
    queryEventsMock.mockResolvedValue({ events: [], total: 0 });
    recordReviewCostMock.mockClear();
    agentExecutionFindFirst.mockReset();
    agentExecutionFindFirst.mockResolvedValue(null);
    taskFindUnique.mockReset();
    taskFindUnique.mockResolvedValue({
      title: 'Task',
      description: 'ユーザーが CSV を出力できる',
      goals: JSON.stringify(['出力が1秒以内']),
      constraints: JSON.stringify(['新規依存を入れない']),
      acceptanceCriteria: null,
    });
  });
  afterEach(() => {
    auxMode = 'api';
  });

  // NOTE: Seats are roles with fixed tiers now, so the review no longer reads
  // "the implementer's model" from the newest execution at all — which also
  // means a jury cost row can never be mistaken for the implementer run.
  it('never reads the newest execution (so never a jury cost row) to seat the jury', async () => {
    sendAIMessage.mockResolvedValue({ content: '{"verdict":"pass","findings":[]}' });
    await reviewDiffAdversarially({ taskId: 3, worktreePath: '/wt' });
    expect(agentExecutionFindFirst).not.toHaveBeenCalled();
  });

  it('keeps minor findings on a PASS in the timeline event', async () => {
    sendAIMessage.mockResolvedValue({
      content: JSON.stringify({
        verdict: 'pass',
        findings: [{ severity: 'minor', summary: '命名が曖昧', evidence: 'a.ts:1' }],
      }),
      tokensUsed: 10,
      costUsd: 0.01,
    });
    const r = await reviewDiffAdversarially({ taskId: 3, worktreePath: '/wt' });
    expect(r.verdict).toBe('pass');
    // One minor finding from each of the two reviewer seats.
    expect(r.findings).toHaveLength(2);
    const event = (
      appendEventMock.mock.calls as unknown as Array<[{ payload: Record<string, unknown> }]>
    ).at(-1)![0];
    expect(event.payload.findings).toHaveLength(2);
    expect((event.payload.jurors as Array<{ findings: unknown[] }>)[0].findings).toHaveLength(1);
  });

  it('records the review cost once per production review, never for dry runs', async () => {
    sendAIMessage.mockResolvedValue({
      content: '{"verdict":"pass","findings":[]}',
      tokensUsed: 10,
      costUsd: 0.01,
    });
    await reviewDiffAdversarially({ taskId: 3, worktreePath: '/wt' });
    expect(recordReviewCostMock).toHaveBeenCalledTimes(1);
    const arg = recordReviewCostMock.mock.calls[0][0] as {
      jurors: Array<{ usage?: { costUsd?: number } }>;
    };
    expect(arg.jurors.every((j) => j.usage?.costUsd === 0.01)).toBe(true);

    recordReviewCostMock.mockClear();
    await reviewDiffAdversarially({ taskId: 3, worktreePath: '/wt', suppressEventLog: true });
    expect(recordReviewCostMock).not.toHaveBeenCalled();
  });

  // Fingerprint of the default getDiff mock — the diff under review.
  const reviewedFp = fingerprintDiff([{ filename: 'a.ts', status: 'M', patch: '+line' }]);
  const failedMeasurement = (target: Record<string, unknown> | undefined) => ({
    payload: {
      measuredAt: '2026-11-09T00:00:00Z',
      target,
      result: {
        ok: false,
        verdict: 'fail',
        summary: 's',
        changedFiles: [],
        checks: [{ name: 'test', ran: true, ok: false, errorCount: 1, details: 'old.test.ts' }],
      },
    },
    createdAt: new Date(),
  });

  it('never hands the jury a measurement of another diff or worktree as counter-evidence', async () => {
    // Earlier run measured a FAILING diff; the code was fixed since, and this
    // review's diff was not measured (verifier skipped). The old failure must
    // not appear as evidence against the current claim — G2 review item 4.
    for (const target of [
      { worktreePath: '/wt', diffFingerprint: 'fp-of-the-old-diff' },
      // Worktree rebuilt (task 539 recovery): same diff, different worktree.
      { worktreePath: '/wt-before-rebuild', diffFingerprint: reviewedFp },
      // Recorded before targets existed.
      undefined,
    ]) {
      sendAIMessage.mockClear();
      appendEventMock.mockClear();
      queryEventsMock.mockResolvedValue({ events: [failedMeasurement(target)], total: 1 });
      sendAIMessage.mockResolvedValue({ content: '{"verdict":"pass","findings":[]}' });
      await reviewDiffAdversarially({ taskId: 3, worktreePath: '/wt' });
      const prompt = (
        sendAIMessage.mock.calls as unknown as Array<[{ messages: Array<{ content: string }> }]>
      )[0][0].messages[0].content;
      expect(prompt).not.toContain('old.test.ts');
      expect(prompt).toContain('実測データなし');
      const event = (
        appendEventMock.mock.calls as unknown as Array<[{ payload: Record<string, unknown> }]>
      ).find((c) => (c[0] as { eventType?: string }).eventType === 'adversarial_review')![0];
      expect(event.payload.measuredInput).toBe(false);
      expect(event.payload.measurementStale).toBe(true);
    }
  });

  it('gives the jury the task description/goals/constraints and the RAW measurement', async () => {
    queryEventsMock.mockResolvedValue({
      events: [
        {
          payload: {
            measuredAt: '2026-11-10T00:00:00Z',
            target: { worktreePath: '/wt', diffFingerprint: reviewedFp },
            result: {
              ok: false,
              verdict: 'fail',
              summary: 's',
              changedFiles: [],
              checks: [
                { name: 'test', ran: true, ok: false, errorCount: 1, details: 'boom.test.ts' },
              ],
            },
          },
        },
      ],
      total: 1,
    });
    readWorkflowFile.mockImplementation(((_id: number, type: string) =>
      Promise.resolve(
        type === 'verify' ? '## 総合判定\n✅ 合格\n## 所見\nverifier の推論メモ' : 'plan content',
      )) as never);
    sendAIMessage.mockResolvedValue({ content: '{"verdict":"pass","findings":[]}' });
    await reviewDiffAdversarially({ taskId: 3, worktreePath: '/wt' });
    const prompt = (
      sendAIMessage.mock.calls as unknown as Array<[{ messages: Array<{ content: string }> }]>
    )[0][0].messages[0].content;
    expect(prompt).toContain('ユーザーが CSV を出力できる');
    expect(prompt).toContain('出力が1秒以内');
    expect(prompt).toContain('新規依存を入れない');
    expect(prompt).toContain('test: ❌ 1件');
    expect(prompt).toContain('boom.test.ts');
    expect(prompt).toContain('✅ 合格');
    // Independence: only verify.md's claim line, never the verifier's reasoning.
    expect(prompt).not.toContain('verifier の推論メモ');
    readWorkflowFile.mockReset();
    readWorkflowFile.mockResolvedValue('plan content');
  });
});
