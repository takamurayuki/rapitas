/**
 * verifier-ground-truth テスト
 *
 * GROUND TRUTH ブロックが、下書きが既定オフなら外出し前と同一の文字列であること、
 * 有効時だけ下書きが後ろに付くことを固定する。
 */
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';

const findExecution = mock(async (..._a: unknown[]) => ({ id: 5 }));
let sessions: Array<{ id: number }> = [{ id: 11 }];
mock.module('../../config/database', () => ({
  prisma: {
    agentExecution: { findFirst: findExecution },
    developerModeConfig: { findUnique: async () => ({ agentSessions: sessions }) },
    task: { findUnique: async () => ({ acceptanceCriteria: null }) },
  },
}));
mock.module('./workflow-file-utils', () => ({ readWorkflowFile: async () => null }));
mock.module('../agents/verification/acceptance-self-check', () => ({
  resolveAcceptanceCriteria: () => [],
}));
const recordVerificationMeasurement = mock(async (..._a: unknown[]) => {});
mock.module('../agents/verification/verification-measurement-record', () => ({
  recordVerificationMeasurement,
}));
let measuredResult: unknown = null;
mock.module('../agents/verification/automated-verifier', () => ({
  runAutomatedVerification: async () => measuredResult,
  renderVerificationMarkdown: () => 'RENDERED',
  requiresTestsForTask: () => true,
}));

// The job path is covered by verifier-ground-truth.job.test.ts; here it is
// unavailable so these cases pin the direct-run output. Mirrors every value export.
mock.module('./verification-job-runner', () => ({
  beginVerificationRun: async () => {
    throw new Error('job path not under test here');
  },
  runVerificationGateAndRecord: async () => null,
  buildCacheInputs: async () => ({}),
  computeVerificationCacheKey: async () => null,
}));

const { buildGroundTruthBlock } = await import('./verifier-ground-truth');

const args = (language: 'ja' | 'en' = 'ja') => ({
  taskId: 1626,
  task: { title: 't', description: null },
  language,
  worktreePath: '/wt',
  preferredBaseBranch: 'develop',
  diffFingerprint: 'fp',
});
const measured = {
  ok: false,
  verdict: 'fail',
  summary: '',
  changedFiles: ['a.ts'],
  checks: [{ name: 'test', ran: true, ok: false, errorCount: 1, passedCount: 3 }],
};
const KEY = 'RAPITAS_VERIFY_DRAFT_USE';
let prev: string | undefined;
beforeEach(() => {
  prev = process.env[KEY];
  delete process.env[KEY];
  measuredResult = measured;
  recordVerificationMeasurement.mockClear();
  findExecution.mockClear();
  sessions = [{ id: 11 }];
});
afterEach(() => {
  if (prev === undefined) delete process.env[KEY];
  else process.env[KEY] = prev;
});

test('既定（下書きオフ）は外出し前と同一の文字列で、実測を記録する', async () => {
  const block = await buildGroundTruthBlock(args());
  expect(block).toBe(
    '# 自動検証の実測結果（worktree で実行済み・GROUND TRUTH）\n\n' +
      '> **これは worktree に対し実際に実行した lint/型/テストの結果です（総合: ❌ 失敗）。** verify.md の「テスト結果」「品質メトリクス」「総合判定」はこの実測と矛盾してはならない。実測が ❌ なら verify.md も ❌ 検証失敗 とし、合格を捏造しないこと。実測が ✅ なら自信を持って合格と記載してよい。\n\n' +
      'RENDERED\n\n## verify.md の申告ひな形は作れませんでした\n\n' +
      '理由: 自己検証ジョブを起動または実行できなかった（直接の測定には引用できる runId が無い）\n\n' +
      '自己検証を実行できる場合は、最後の GET 応答の `claimTemplate` を `# 検証レポート` の見出しの後に貼ってください。実行できない場合は、値を推測して申告を作らないでください。',
  );
  expect(recordVerificationMeasurement).toHaveBeenCalledTimes(1);
});

test('latest-run: ground truth', async () => {
  await buildGroundTruthBlock(args());
  const [read] = findExecution.mock.calls[0] as [{ where: Record<string, unknown> }];
  expect(read.where.sessionId).toEqual({ in: [11] });
  expect(read.where.session).toBeUndefined();
  expect(recordVerificationMeasurement.mock.calls[0][2]).toMatchObject({ executionId: 5 });
});

test('latest-run: ground truth records no execution for a task without sessions', async () => {
  sessions = [];
  await buildGroundTruthBlock(args());
  expect(findExecution).not.toHaveBeenCalled();
  expect(recordVerificationMeasurement.mock.calls[0][2]).toMatchObject({ executionId: null });
});

test('英語ヘッダーも従来どおり', async () => {
  const block = await buildGroundTruthBlock(args('en'));
  expect(
    block.startsWith('# Automated verification — MEASURED on the worktree (GROUND TRUTH)'),
  ).toBe(true);
  expect(block).toContain('(overall: ❌ fail)');
});

test('下書きを有効にすると、変更ファイル表・件数・ゲート結果が後ろに付く', async () => {
  process.env[KEY] = '1';
  const block = await buildGroundTruthBlock(args());
  expect(block).toContain('RENDERED\n\n# verify.md 下書き');
  expect(block).toContain('| a.ts |');
  expect(block).toContain('通過: 3');
  expect(block).toContain('| test | 失敗 |');
});

test('実測が得られなければ空文字（下書きだけを単独で出さない）', async () => {
  process.env[KEY] = '1';
  measuredResult = null;
  expect(await buildGroundTruthBlock(args())).toBe('');
});

test('ジョブが使えなければ作れない理由を書く', async () => {
  const block = await buildGroundTruthBlock(args('en'));
  expect(block).toContain('## No claim template could be built');
  expect(block).toContain('the self-verification job could not be started or run');
});
