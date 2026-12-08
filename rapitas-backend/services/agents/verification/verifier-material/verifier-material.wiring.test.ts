/**
 * verifier-material.wiring テスト
 *
 * 本番の入口（reviewDiffAdversarially）から呼び、意見が割れたときの検証席の
 * 入力に作業ツリーの本文と計画本文が届くこと、材料があっても undetermined は
 * 人の判断待ちになることを確かめる。インフラはモジュール境界でモックする。
 */
import { describe, it, expect, mock, beforeEach, afterAll } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fakeGithubToken } from '../check-catalog/catalog-repo.fixture';

type Sent = { systemPrompt?: string; messages: Array<{ content: string }> };
let reviewerCalls = 0;
let verifierPrompt = '';
const failReply = JSON.stringify({
  verdict: 'fail',
  severity: 90,
  findings: [
    {
      severity: 'blocker',
      summary: 'updateQueueItem に排他がない',
      evidence: 'src/runner.ts:2 と .env.local と src/leak.ts:1',
      criterion: '受入基準1',
    },
  ],
});
const sendAIMessage = mock(async (o: Sent) => {
  if (o.systemPrompt?.includes('careful verifier')) {
    verifierPrompt = o.messages[0]!.content;
    return { content: '{"results":[{"index":1,"status":"undetermined","note":"実行が必要"}]}' };
  }
  reviewerCalls++;
  return { content: reviewerCalls === 1 ? failReply : '{"verdict":"pass","findings":[]}' };
});

mock.module('../../orchestrator/git-operations/core/diff-structured', () => ({
  getDiff: mock(async () => [
    { filename: 'src/runner.ts', status: 'M', additions: 1, deletions: 0, patch: '+run();' },
  ]),
}));
mock.module('../../../../utils/ai-client', () => ({ sendAIMessage, getAuxAiMode: () => 'cli' }));
mock.module('../../../ai/model-tier-table/configured-vendors', () => ({
  resolveConfiguredVendors: async () => ({ configured: ['anthropic'], unconfigured: [] }),
}));
mock.module('../../../workflow/workflow-file-utils', () => ({
  resolveWorkflowDir: mock(async () => ({ dir: '/wf/1' })),
  readWorkflowFile: mock(
    async () => `## 前半\n${'a'.repeat(5000)}\n## 本番の入口\nPLAN_ENTRY_MARK`,
  ),
}));
mock.module('../../../memory/timeline', () => ({
  appendEvent: mock(async () => ({ id: 1 })),
  queryEvents: mock(async () => ({ events: [] as unknown[], total: 0 })),
}));
mock.module('../../../observability/decision-trace', () => ({
  recordDecision: mock(async () => {}),
}));
mock.module('../../../../config/database', () => ({
  prisma: {
    agentExecution: {
      findFirst: mock(async () => null),
      findMany: mock(async () => [{ modelName: 'claude-sonnet-5-5' }]),
    },
    agentExecutionConfig: { findUnique: mock(async () => null) },
    task: { findUnique: mock(async () => ({ title: 'Task', acceptanceCriteria: '["排他"]' })) },
  },
}));
mock.module('../../../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));

const { reviewDiffAdversarially, resetJurorHealth } = await import('../adversarial-diff-review');

const repo = mkdtempSync(join(tmpdir(), 'verifier-wiring-'));
const put = (rel: string, body: string) => {
  mkdirSync(dirname(join(repo, rel)), { recursive: true });
  writeFileSync(join(repo, rel), body);
};
execFileSync('git', ['init', '-q'], { cwd: repo });
put('src/runner.ts', 'export function run() {\n  updateQueueItem();\n}\n');
put('src/queue.ts', "export function updateQueueItem() {\n  return 'BODY_NOT_IN_DIFF';\n}\n");
put('.env.local', 'API_KEY=ENV_SECRET_MARK\n');
put('src/leak.ts', `export const t = '${fakeGithubToken()}'; // LEAK_MARK\n`);
afterAll(() => rmSync(repo, { recursive: true, force: true }));

beforeEach(() => {
  reviewerCalls = 0;
  verifierPrompt = '';
  resetJurorHealth();
});

const review = () =>
  reviewDiffAdversarially({ taskId: 1, worktreePath: repo, suppressEventLog: true });

describe('検証席の材料の配線', () => {
  it('入口から差分にない関数本体が検証席に届く', async () => {
    await review();
    expect(verifierPrompt).toContain('BODY_NOT_IN_DIFF');
    expect(verifierPrompt).toContain('src/queue.ts');
  });

  it('入口から計画本文が検証席に届く', async () => {
    await review();
    expect(verifierPrompt).toContain('PLAN_ENTRY_MARK');
  });

  it('入口から秘密ファイルは届かない', async () => {
    await review();
    expect(verifierPrompt).toContain('秘密情報');
    expect(verifierPrompt).not.toContain('ENV_SECRET_MARK');
    expect(verifierPrompt).not.toContain('LEAK_MARK');
  });

  it('材料の収集に失敗しても、指摘は消えず保留になる', async () => {
    const result = await reviewDiffAdversarially({
      taskId: 1,
      worktreePath: join(repo, 'no-such-dir'),
      suppressEventLog: true,
    });
    expect(verifierPrompt).toContain('本文の収集に失敗しました');
    expect(result.verdict).toBe('hold');
  });

  it('材料があっても undetermined は保留になる', async () => {
    const result = await review();
    expect(verifierPrompt).toContain('BODY_NOT_IN_DIFF');
    expect(result.verdict).toBe('hold');
    expect(result.awaitingHuman).toBeTruthy();
  });
});
