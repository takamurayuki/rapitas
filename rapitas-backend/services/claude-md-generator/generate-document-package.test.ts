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

const send = mock(
  async (_options: AIRequestOptions): Promise<AIResponse> => ({
    content: '{"claude_md":"# C"}',
    tokensUsed: 0,
  }),
);
mock.module('../../utils/ai-client', () => aiClientStub({ sendAIMessage: send }));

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

beforeEach(() => send.mockClear());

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

  it('accepts a message of exactly 100,000 characters', async () => {
    await generateDocumentPackage({ ...body, reviewAnswers: 'x' }, allow);
    const base = send.mock.calls[0][0].messages[0].content.length - 1;

    await generateDocumentPackage({ ...body, reviewAnswers: 'x'.repeat(100_000 - base) }, allow);

    expect(send.mock.calls[1][0].messages[0].content).toHaveLength(100_000);
  });
});
