/**
 * adversarial-diff-review.report-wiring.test
 *
 * Through the real review entry point: the saved report body is read once and
 * reaches both reviewer calls and the verifier call; without a body (or when
 * the read fails) the review proceeds and no section appears.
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
let reportBody: string | null = null;
let readThrows = false;
const readReportBody = mock(async (_id: number) => {
  if (readThrows) throw new Error('db down');
  return reportBody;
});
mock.module('../../workflow/report-deliverable/report-body', () => ({ readReportBody }));
mock.module('../../../config/database', () => ({
  prisma: {
    agentExecution: {
      findFirst: mock(() => Promise.resolve(null)),
      findMany: mock(async () => []),
    },
    agentExecutionConfig: { findUnique: mock(() => Promise.resolve(null)) },
    task: { findUnique: mock(() => Promise.resolve({ title: 'Task', acceptanceCriteria: null })) },
  },
}));
mock.module('../../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));

const { reviewDiffAdversarially, resetJurorHealth } = await import('./adversarial-diff-review');

const HEADING = '## 報告の本文（成果物・参考資料）';

beforeEach(() => {
  prompts.length = 0;
  reviewerCalls = 0;
  reportBody = null;
  readThrows = false;
  readReportBody.mockClear();
  sendAIMessage.mockClear();
  resetJurorHealth();
});

describe('reviewDiffAdversarially — 報告の本文', () => {
  it('reviewDiffAdversarially 経由で審査役と検証席の入力に本文が届く', async () => {
    reportBody = '報告の結論ZZZ';
    await reviewDiffAdversarially({ taskId: 1, worktreePath: '/wt' });
    const reviewers = prompts.filter((p) => !p.startsWith('あなたは検証担当'));
    const verifier = prompts.filter((p) => p.startsWith('あなたは検証担当'));
    expect(reviewers.length).toBe(2);
    expect(verifier.length).toBe(1);
    for (const p of [...reviewers, ...verifier]) {
      expect(p).toContain(HEADING);
      expect(p).toContain('報告の結論ZZZ');
    }
    // 入口は本文を1回だけ読み両席へ同じ値を渡す
    expect(readReportBody).toHaveBeenCalledTimes(1);
  });

  it('本文が無いとき審査役と検証席の入力に節は現れない', async () => {
    await reviewDiffAdversarially({ taskId: 1, worktreePath: '/wt' });
    expect(prompts.length).toBe(3);
    for (const p of prompts) expect(p).not.toContain(HEADING);
  });

  it('本文の読取に失敗しても審査は続行し本文は現れない', async () => {
    readThrows = true;
    reportBody = '見えてはいけない';
    const result = await reviewDiffAdversarially({ taskId: 1, worktreePath: '/wt' });
    expect(result).toBeDefined();
    expect(prompts.length).toBe(3);
    for (const p of prompts) expect(p).not.toContain('見えてはいけない');
  });
});
