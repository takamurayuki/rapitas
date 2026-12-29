/**
 * post-execution-review-helpers caller テスト
 *
 * runAIReview が sendAIMessage に caller として diff-review を渡すことを、実物の
 * runAIReview を呼んで確かめる（文字列検索ではコメントへ移した場合を検出できない）。
 */
import { expect, mock, test } from 'bun:test';

mock.module('../../../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));
const sent: Array<{ caller?: string }> = [];
mock.module('../../../../utils/ai-client', () => ({
  sendAIMessage: async (opts: { caller?: string }) => {
    sent.push(opts);
    return { content: '{"approved":true,"summary":"s","issues":[],"commitMessage":"c"}' };
  },
}));
mock.module('../../../../services/local-llm', () => ({
  getLocalLLMStatus: async () => ({ available: false }),
}));
mock.module('../../../../services/agents/agent-worker-manager', () => ({
  AgentWorkerManager: { getInstance: () => ({}) },
}));
mock.module('../../../../config/database', () => ({ prisma: {} }));

const { runAIReview } = await import('./post-execution-review-helpers');

test('runAIReview が caller に diff-review を渡す', async () => {
  const result = await runAIReview('title', 'diff');
  expect(result?.approved).toBe(true);
  expect(sent).toHaveLength(1);
  expect(sent[0].caller).toBe('diff-review');
});
