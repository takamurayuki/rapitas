/**
 * generate-document-package.test
 *
 * Pins what is handed to the model and the outer deadline. The HTTP contract of
 * every other path is pinned in routes/ai/claude-md-generator.
 */
import { beforeEach, describe, expect, it, mock } from 'bun:test';
import { aiClientStub } from '../../tests/helpers/ai-client-stub';
import type { AIRequestOptions, AIResponse } from '../../utils/ai-client/types';
import type { ClaudeMdRequest } from './document-package-prompt';
import { buildFallbackResponse } from './fallback-package';

const send = mock(
  async (_options: AIRequestOptions): Promise<AIResponse> => ({
    content: '{"claude_md":"# C"}',
    tokensUsed: 0,
  }),
);
mock.module('../../utils/ai-client', () => aiClientStub({ sendAIMessage: send }));

// Delegates to the real check unless a test flips the switch, so only the throwing
// case is synthetic.
// NOTE: Snapshot before mock.module — bun patches the live namespace, so reading
// it afterwards would call the wrapper itself and recurse forever.
const realConsistency = { ...(await import('../organization/spec-consistency')) };
let checkThrows = false;
mock.module('../organization/spec-consistency', () => ({
  ...realConsistency,
  checkSpecConsistency: (docs: Parameters<typeof realConsistency.checkSpecConsistency>[0]) => {
    if (checkThrows) throw new Error('check down');
    return realConsistency.checkSpecConsistency(docs);
  },
}));

const { generateDocumentPackage, renderContext } = await import('./generate-document-package');
const { systemPrompt } = await import('./document-package-prompt');

const body: ClaudeMdRequest = {
  genre: 'ゲーム',
  subs: 'パズル',
  elems: 'AI',
  plat: 'Web',
  scale: 'small',
  prio: '速度',
  proposal: {
    id: 'A',
    name: '名前',
    tagline: 't',
    concept: '概念',
    unique: '独自',
    difficulty: 'easy',
    tech_hint: ['x', 'y'],
  },
};
const allow = { allowAiCall: () => true };

beforeEach(() => {
  send.mockClear();
  checkThrows = false;
});

describe('generateDocumentPackage', () => {
  it('hands the model the same message, prompt, model and CLI cap as before', async () => {
    await generateDocumentPackage(body, allow);

    const userMessage = [
      'アプリ名: 名前',
      'コンセプト: 概念',
      'ジャンル: ゲーム / パズル',
      '追加機能: AI',
      'プラットフォーム: Web',
      '規模: small',
      '優先事項: 速度',
      '独自機能: 独自',
      '技術ヒント: x、y',
      renderContext(undefined),
    ]
      .join('\n')
      .trim();
    expect(send.mock.calls).toEqual([
      [
        {
          provider: 'claude',
          model: 'claude-sonnet-5',
          messages: [{ role: 'user', content: userMessage }],
          systemPrompt,
          timeoutMs: 600_000,
        },
      ],
    ]);
  });

  it('falls back with the abort reason once the outer deadline passes', async () => {
    send.mockImplementationOnce(async () => {
      await Bun.sleep(200);
      throw new Error('late failure');
    });

    const result = await generateDocumentPackage(body, { ...allow, timeoutMs: 20 });

    expect(result).toMatchObject({
      degraded: true,
      degradedReason: 'AI呼び出しが失敗しました: The operation was aborted due to timeout',
    });
    // The late rejection must stay handled; bun fails the test otherwise.
    await Bun.sleep(300);
  });

  it('uses the generic reason when the provider throws a non-Error', async () => {
    send.mockImplementationOnce(async () => {
      throw 'boom';
    });

    const result = await generateDocumentPackage(body, allow);

    expect(result).toMatchObject({
      degradedReason: 'バックエンドがエラーを返しました: AIとの通信中にエラーが発生しました',
    });
  });

  it('does not consume a rate-limit slot for a message that is too long', async () => {
    const allowAiCall = mock(() => true);

    const result = await generateDocumentPackage(
      { ...body, reviewAnswers: 'あ'.repeat(100_000) },
      { allowAiCall },
    );

    expect(result).toMatchObject({
      degradedReason: 'バックエンドがエラーを返しました: Validation error',
    });
    expect(allowAiCall).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('does not consume a rate-limit slot when the message cannot be built', async () => {
    const allowAiCall = mock(() => true);

    await expect(
      generateDocumentPackage({ genre: 'x' } as ClaudeMdRequest, { allowAiCall }),
    ).rejects.toThrow(TypeError);
    expect(allowAiCall).not.toHaveBeenCalled();
  });

  describe('score', () => {
    const reply = (extra: Record<string, unknown>) => async (): Promise<AIResponse> => ({
      content: JSON.stringify({ claude_md: '# C', ...extra }),
      tokensUsed: 0,
    });

    it('generateDocumentPackage never returns AI score for empty requirements', async () => {
      // Replaced input: the model claims 99 and the requirements hold zero features.
      send.mockImplementationOnce(reply({ score: 99, requirements: '' }));
      const noScaffold = await generateDocumentPackage(body, allow);
      send.mockImplementationOnce(
        reply({ score: 99, requirements: '', scaffold: [{ path: 'a.ts', content: 'x' }] }),
      );
      const withScaffold = await generateDocumentPackage(body, allow);

      // no_requirements is one error: 100 - 15 (- 20 without scaffold).
      expect(noScaffold.score).toBe(65);
      expect(withScaffold.score).toBe(85);
      for (const r of [noScaffold, withScaffold]) {
        expect(r.score).not.toBe(99);
        expect(r.score).not.toBe(95);
        expect(r).not.toHaveProperty('scoreCheckError');
        expect(r.degraded).toBeUndefined();
      }
    });

    it('generateDocumentPackage does not default a missing AI score to 95', async () => {
      const result = await generateDocumentPackage(body, allow);

      expect(result.score).toBe(65);
    });

    it('generateDocumentPackage keeps fallback score 20 on AI failure', async () => {
      send.mockImplementationOnce(async () => {
        throw new Error('down');
      });

      const result = await generateDocumentPackage(body, allow);

      expect(result.score).toBe(buildFallbackResponse(body.proposal, body.plat, body.scale).score);
      expect(result.score).toBe(20);
      expect(result.degraded).toBe(true);
      expect(result).not.toHaveProperty('scoreCheckError');
    });

    it('generateDocumentPackage reports scoreCheckError when the check throws', async () => {
      checkThrows = true;
      send.mockImplementationOnce(reply({ score: 99, requirements: '' }));

      const result = await generateDocumentPackage(body, allow);

      expect(result.score).toBe(0);
      expect(result.scoreCheckError).toBe('check down');
      expect(result.degraded).toBeUndefined();
      expect(result).not.toHaveProperty('degradedReason');
    });

    it('does not ask the model to grade itself', () => {
      expect(systemPrompt).not.toContain('95点以上');
      expect(systemPrompt).not.toContain('"score"');
    });
  });

  it('accepts a message of exactly 100,000 characters', async () => {
    await generateDocumentPackage({ ...body, reviewAnswers: 'x' }, allow);
    const base = send.mock.calls[0][0].messages[0].content.length - 1;

    await generateDocumentPackage({ ...body, reviewAnswers: 'x'.repeat(100_000 - base) }, allow);

    expect(send.mock.calls[1][0].messages[0].content).toHaveLength(100_000);
  });
});
