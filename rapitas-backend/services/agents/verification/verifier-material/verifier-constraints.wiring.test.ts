/**
 * verifier-constraints.wiring テスト
 *
 * 本番の入口（reviewDiffAdversarially）から呼び、タスクの constraints の本文が
 * 検証席の指示に届くこと、空なら節が出ないことを確かめる。
 */
import { describe, it, expect, mock, beforeEach, afterAll } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

type Sent = { systemPrompt?: string; messages: Array<{ content: string }> };
let constraints: string | null = null;
let reviewerCalls = 0;
let verifierPrompt = '';
const failReply = JSON.stringify({
  verdict: 'fail',
  severity: 90,
  findings: [
    {
      severity: 'blocker',
      summary: 'run に排他がない',
      evidence: 'src/runner.ts:2',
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
  readWorkflowFile: mock(async () => '## 計画'),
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
    task: {
      findUnique: mock(async () => ({
        title: 'Task',
        acceptanceCriteria: '["排他"]',
        constraints,
      })),
    },
  },
}));
mock.module('../../../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));

const { reviewDiffAdversarially, resetJurorHealth } = await import('../adversarial-diff-review');
const { runTwoSeatJury } = await import('../two-seat-jury-run');

const repo = mkdtempSync(join(tmpdir(), 'verifier-constraints-'));
mkdirSync(join(repo, 'src'), { recursive: true });
execFileSync('git', ['init', '-q'], { cwd: repo });
writeFileSync(join(repo, 'src/runner.ts'), 'export function run() {\n  return 1;\n}\n');
afterAll(() => rmSync(repo, { recursive: true, force: true }));

beforeEach(() => {
  reviewerCalls = 0;
  verifierPrompt = '';
  constraints = null;
  resetJurorHealth();
});

const review = () =>
  reviewDiffAdversarially({ taskId: 1, worktreePath: repo, suppressEventLog: true });

describe('検証席への constraints の配線', () => {
  it('constraints の本文が検証席の指示に含まれる', async () => {
    constraints = JSON.stringify(['CONSTRAINT_MARK_A: 読めない場合は止める', 'CONSTRAINT_MARK_B']);
    await review();
    expect(verifierPrompt).toContain('CONSTRAINT_MARK_A: 読めない場合は止める');
    expect(verifierPrompt).toContain('CONSTRAINT_MARK_B');
  });

  it('constraints が空ならプロンプトが変わらない', async () => {
    constraints = null;
    await review();
    const without = verifierPrompt;
    expect(without).toContain('## 確かめる指摘');
    expect(without).not.toContain('制約 (constraints)');
    constraints = '[]';
    reviewerCalls = 0;
    await review();
    expect(verifierPrompt).toBe(without);
  });

  it('runTwoSeatJury の VerifierInputs.constraints が buildVerifierPrompt を通って検証席に届く', async () => {
    await runTwoSeatJury('prompt', {
      taskTitle: 'Task',
      acceptanceCriteria: ['排他'],
      planContent: '## 計画',
      diffText: '+run();',
      worktreePath: repo,
      changedFiles: ['src/runner.ts'],
      constraints: ['CONSTRAINT_DIRECT_MARK'],
    });
    expect(verifierPrompt).toContain('CONSTRAINT_DIRECT_MARK');
  });
});
