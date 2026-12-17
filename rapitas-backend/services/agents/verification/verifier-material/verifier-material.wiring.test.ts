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
const { collectVerifierMaterial } = await import('./collect-verifier-material');
const { setScannerPathForTest } = await import('./related-tests-material');

const repo = mkdtempSync(join(tmpdir(), 'verifier-wiring-'));
const put = (rel: string, body: string) => {
  mkdirSync(dirname(join(repo, rel)), { recursive: true });
  writeFileSync(join(repo, rel), body);
};
execFileSync('git', ['init', '-q'], { cwd: repo });
put('src/runner.ts', 'export function run() {\n  updateQueueItem();\n}\n');
put('src/queue.ts', "export function updateQueueItem() {\n  return 'BODY_NOT_IN_DIFF';\n}\n");
put(
  'src/runner.test.ts',
  "import { run } from './runner';\nit('RUNNER_TEST_NAME_MARK', () => run());\n",
);
put(
  'src/comment.test.ts',
  "// import { run } from './runner';\nit('COMMENT_ONLY_MARK', () => {});\n",
);
put(
  'src/fixture.test.ts',
  "const code = `import { run } from './runner';`;\nit('FIXTURE_ONLY_MARK', () => {});\n",
);
put(
  'src/each.test.ts',
  "import { run } from './runner';\nit.each([[1], [2]])('EACH_MARK %s', () => run());\n",
);
put('src/dir/index.ts', 'export const d = 1;\n');
put('src/dir/local.test.ts', "import { d } from './index';\nit('LOCAL_INDEX_MARK', () => d);\n");
put('src/dir/sub/dot.test.ts', "import { d } from '..';\nit('DOT_MARK', () => d);\n");
put('src/directory.test.ts', "import { d } from './dir';\nit('DIRECTORY_MARK', () => d);\n");
put('src/other.test.ts', "const s = 'runner';\nit('UNRELATED_TEST_NAME_MARK', () => {});\n");
put('.env.local', 'API_KEY=ENV_SECRET_MARK\n');
put('src/leak.ts', `export const t = '${fakeGithubToken()}'; // LEAK_MARK\n`);
afterAll(() => rmSync(repo, { recursive: true, force: true }));

beforeEach(() => {
  reviewerCalls = 0;
  verifierPrompt = '';
  setScannerPathForTest(null);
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

  it('import するテストだけをパスで渡し、test 名は載せない', async () => {
    await review();
    expect(verifierPrompt).toContain('src/runner.test.ts');
    expect(verifierPrompt).toContain('src/each.test.ts');
    expect(verifierPrompt).not.toContain('src/other.test.ts');
    // import 文に見えるだけのコメント・テンプレートは import ではない
    expect(verifierPrompt).not.toContain('src/comment.test.ts');
    expect(verifierPrompt).not.toContain('src/fixture.test.ts');
    // 仕様: test 名は指示に載せない
    expect(verifierPrompt).not.toContain('RUNNER_TEST_NAME_MARK');
    expect(verifierPrompt).not.toContain('EACH_MARK');
  });

  it('scanner を読み込めない環境でも検証席の指示に縮退の1行が入る', async () => {
    // A path that does not exist: the real module-load failure, through the real entry.
    setScannerPathForTest('../no/such/scan-imports.cjs');
    await review();
    expect(verifierPrompt).toContain('import 解析器を読み込めないため');
    expect(verifierPrompt).not.toContain('src/runner.test.ts');
    expect(verifierPrompt).not.toContain('調査済み');
    // 材料の他の部分は失われない
    expect(verifierPrompt).toContain('BODY_NOT_IN_DIFF');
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

  it('collectVerifierMaterial を直接通しても import するテストだけをパスで渡す', async () => {
    const material = await collectVerifierMaterial({
      worktreePath: repo,
      disputed: [{ severity: 'blocker', summary: 'x', evidence: 'src/runner.ts:2' } as never],
      changedFiles: ['src/runner.ts'],
    });
    expect(material).toContain('src/runner.test.ts');
    expect(material).not.toContain('src/other.test.ts');
    expect(material).not.toContain('RUNNER_TEST_NAME_MARK');
  });

  it('削除済みの追跡ファイルを名指しされても、関連テストとして載せない', async () => {
    put('src/gone.ts', 'export const g = 1;\n');
    put('src/gone.test.ts', "import { g } from './gone';\nit('GONE_MARK', () => g);\n");
    execFileSync('git', ['add', 'src/gone.ts'], { cwd: repo });
    rmSync(join(repo, 'src/gone.ts'));
    const material = await collectVerifierMaterial({
      worktreePath: repo,
      disputed: [{ severity: 'blocker', summary: 'x', evidence: 'src/gone.ts:1' } as never],
      changedFiles: ['src/gone.ts'],
    });
    expect(material).not.toContain('src/gone.test.ts');
  });

  it('collectVerifierMaterial はディレクトリ import のテストを一覧に含める', async () => {
    const material = await collectVerifierMaterial({
      worktreePath: repo,
      disputed: [{ severity: 'blocker', summary: 'x', evidence: 'src/dir/index.ts:1' } as never],
      changedFiles: ['src/dir/index.ts'],
    });
    expect(material).toContain('src/directory.test.ts');
    // 名前を持たない指定子 '..' で index を import するテストも拾う
    expect(material).toContain('src/dir/sub/dot.test.ts');
    // 同じディレクトリから ./index で import するテストも拾う
    expect(material).toContain('src/dir/local.test.ts');
  });
});
