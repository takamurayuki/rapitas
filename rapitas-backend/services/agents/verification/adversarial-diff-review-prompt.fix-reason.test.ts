/**
 * adversarial-diff-review-prompt.fix-reason.test
 *
 * The reason a person wrote with 「直してほしい」 reaches both reviewer prompts and
 * the verifier prompt, through the real review entry point and the real reader
 * (only the database rows are faked); without a reason the prompts are unchanged.
 */
import { describe, it, expect, mock, beforeEach } from 'bun:test';

const getDiff = mock(() =>
  Promise.resolve([{ filename: 'a.ts', status: 'M', additions: 1, deletions: 0, patch: '+line' }]),
);
let reviewerCalls = 0;
const prompts: string[] = [];
const FAIL =
  '{"verdict":"fail","severity":60,"findings":[{"severity":"major","summary":"bad","evidence":"a.ts:1","kind":"semantic","impact":"blocking"}]}';
const sendAIMessage = mock((o: { messages: Array<{ content: string }> }) => {
  const prompt = o.messages[0]!.content;
  prompts.push(prompt);
  if (prompt.startsWith('あなたは検証担当')) {
    return Promise.resolve({ content: '{"results":[{"index":1,"status":"undetermined"}]}' });
  }
  // Reviewers disagree so the verifier seat is asked.
  reviewerCalls += 1;
  return Promise.resolve({
    content: reviewerCalls % 2 === 1 ? FAIL : '{"verdict":"pass","severity":0,"findings":[]}',
  });
});
mock.module('../orchestrator/git-operations/core/diff-structured', () => ({ getDiff }));
mock.module('../../../utils/ai-client', () => ({ sendAIMessage, getAuxAiMode: () => 'cli' }));
mock.module('../../ai/model-tier-table/configured-vendors', () => ({
  resolveConfiguredVendors: async () => ({ configured: ['anthropic'], unconfigured: [] }),
}));
mock.module('../../workflow/workflow-file-utils', () => ({
  resolveWorkflowDir: mock(() => Promise.resolve({ dir: '/wf/1' })),
  readWorkflowFile: mock(() => Promise.resolve('plan content')),
}));
mock.module('../../memory/timeline', () => ({
  appendEvent: mock(() => Promise.resolve({ id: 1 })),
  queryEvents: mock(async () => ({ events: [] as unknown[], total: 0 })),
}));
mock.module('./review-cost-record', () => ({ recordReviewCost: mock(async () => 0) }));
mock.module('../../observability/decision-trace', () => ({
  recordDecision: () => Promise.resolve(),
}));
mock.module('../../workflow/report-deliverable/report-body', () => ({
  readReportBody: async () => null,
}));

interface Row {
  taskId: number;
  cause: string;
  metadata: string;
}
/** Oldest first; the fake returns the newest row matching the query. */
let rows: Row[] = [];
let readThrows = false;
// Other review steps query the same table with a plain cause; only the `in` query is the reason read.
const findFirst = mock(async (q: { where: { taskId: number; cause?: { in?: string[] } } }) => {
  const causes = q.where.cause?.in;
  if (!causes) return null;
  if (readThrows) throw new Error('db down');
  const hits = rows.filter((r) => r.taskId === q.where.taskId && causes.includes(r.cause));
  return hits[hits.length - 1] ?? null;
});
mock.module('../../../config/database', () => ({
  ensureDatabaseConnection: async () => {},
  prisma: {
    agentExecution: {
      findFirst: mock(() => Promise.resolve(null)),
      findMany: mock(async () => []),
    },
    agentExecutionConfig: { findUnique: mock(() => Promise.resolve(null)) },
    task: { findUnique: mock(() => Promise.resolve({ title: 'Task', acceptanceCriteria: null })) },
    workflowTransition: { findFirst, findMany: mock(async () => []) },
  },
}));
const warnings: string[] = [];
const logger = {
  info: () => {},
  warn: (_meta: unknown, message?: string) => warnings.push(message ?? String(_meta)),
  error: () => {},
  debug: () => {},
};
mock.module('../../../config/logger', () => ({ createLogger: () => logger, logger }));

const { reviewDiffAdversarially, resetJurorHealth } = await import('./adversarial-diff-review');
const { buildDiffReviewPrompt } = await import('./adversarial-diff-review-prompt');
const { buildVerifierPrompt } = await import('./verifier-seat');

const HEADING = '## 人の直しの指示';
const REASON = '元々表示されている＋を移動させて表現してくださいQQQ';

const reviewerInput = {
  taskTitle: 'T',
  planContent: 'plan',
  acceptanceCriteria: ['c1'],
  diffText: '+x',
};
const verifierInput = { ...reviewerInput, disputed: [] };

function row(cause: string, reason?: string): Row {
  return { taskId: 1, cause, metadata: JSON.stringify(reason ? { reason } : {}) };
}

async function review() {
  const result = await reviewDiffAdversarially({ taskId: 1, worktreePath: '/wt' });
  return {
    result,
    reviewers: prompts.filter((p) => !p.startsWith('あなたは検証担当')),
    verifier: prompts.filter((p) => p.startsWith('あなたは検証担当')),
  };
}

function expectNoSection() {
  expect(prompts.length).toBe(3);
  for (const p of prompts) {
    expect(p).not.toContain(HEADING);
    expect(p).not.toContain(REASON);
  }
}

beforeEach(() => {
  prompts.length = 0;
  warnings.length = 0;
  reviewerCalls = 0;
  rows = [];
  readThrows = false;
  findFirst.mockClear();
  resetJurorHealth();
});

describe('直しの理由の節 — 指示文の組み立て', () => {
  it('理由が無いとき審査役と検証席の指示文は変わらない', () => {
    const reviewer = buildDiffReviewPrompt(reviewerInput);
    const verifier = buildVerifierPrompt(verifierInput);
    for (const fixReason of [undefined, null, '', '  \n ']) {
      expect(buildDiffReviewPrompt({ ...reviewerInput, fixReason })).toBe(reviewer);
      expect(buildVerifierPrompt({ ...verifierInput, fixReason })).toBe(verifier);
    }
  });

  it('理由があるとき見出しと本文と優先範囲の指示が入る', () => {
    const pairs = [
      [
        buildDiffReviewPrompt({ ...reviewerInput, fixReason: REASON }),
        buildDiffReviewPrompt(reviewerInput),
      ],
      [
        buildVerifierPrompt({ ...verifierInput, fixReason: REASON }),
        buildVerifierPrompt(verifierInput),
      ],
    ];
    for (const [withReason, without] of pairs) {
      expect(withReason).toContain(HEADING);
      expect(withReason).toContain(`理由の本文:\n${REASON}\n`);
      expect(withReason).toContain('計画 (plan.md) と選んだモックより優先します');
      expect(withReason).toContain('欠陥から外すのは理由とぶつかる部分だけです');
      expect(withReason).toContain('それ以外の指摘');
      expect(withReason).toContain('通常どおり判定する');
      const start = withReason!.indexOf(`\n${HEADING}`);
      const end = withReason!.indexOf(`${REASON}\n`) + REASON.length + 1;
      expect(withReason!.slice(0, start) + withReason!.slice(end)).toBe(without!);
    }
  });
});

describe('reviewDiffAdversarially — 直しの理由', () => {
  it('入口から審査役の指示文に理由が届く', async () => {
    rows = [row('screen_result_question'), row('screen_result_fix', REASON)];
    const { reviewers } = await review();
    expect(reviewers.length).toBe(2);
    for (const p of reviewers) {
      expect(p).toContain(HEADING);
      expect(p).toContain(REASON);
    }
    expect(warnings.filter((w) => w.includes('Fix reason'))).toEqual([]);
  });

  it('入口から検証席の指示文に理由が届く', async () => {
    rows = [row('screen_result_fix', REASON)];
    const { verifier } = await review();
    expect(verifier.length).toBe(1);
    expect(verifier[0]).toContain(HEADING);
    expect(verifier[0]).toContain(REASON);
    // 入口は理由を1回だけ読み両席へ同じ値を渡す
    const reads = findFirst.mock.calls.filter(([q]) =>
      q.where.cause?.in?.includes('screen_result_fix'),
    );
    expect(reads.length).toBe(1);
  });

  it('確認済みが最新なら理由は渡らない', async () => {
    rows = [row('screen_result_fix', REASON), row('screen_result_confirmed')];
    await review();
    expectNoSection();
  });

  it('確認の行が無ければ理由は渡らない', async () => {
    await review();
    expectNoSection();
  });

  it('直しの後の未回答の確認が最新なら理由は渡らない', async () => {
    rows = [row('screen_result_fix', REASON), row('screen_result_question')];
    await review();
    expectNoSection();
  });

  it('理由の読み出しに失敗しても警告して審査を続ける', async () => {
    rows = [row('screen_result_fix', REASON)];
    readThrows = true;
    const { result } = await review();
    expect(result.unknownReason).not.toBe('error');
    expectNoSection();
    expect(warnings.filter((w) => w.includes('Fix reason')).length).toBe(1);
  });
});
