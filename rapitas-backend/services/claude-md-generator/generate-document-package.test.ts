/**
 * generate-document-package.test
 *
 * Pins what is handed to the model, the first stage's cap and the score. The four
 * stages' boundaries are pinned in generate-document-package-stages.test.ts; the
 * HTTP contract of every other path is pinned in routes/ai/claude-md-generator.
 */
import { beforeEach, describe, expect, it, mock } from 'bun:test';
import { aiClientStub } from '../../tests/helpers/ai-client-stub';
import type { AIRequestOptions, AIResponse } from '../../utils/ai-client/types';
import type { ClaudeMdRequest } from './document-package-prompt';
import { STAGE_PROMPTS, type StageKey } from './document-package-stage-prompts';
import { buildFallbackResponse } from './fallback-package';
import { scoreDocumentPackage } from './spec-score';

const DOCS = { requirements: 'R', design: 'D', adr: 'A' };

/** What each stage answers unless a test overrides fields. */
const STAGE_DEFAULTS: Record<StageKey, Record<string, unknown>> = {
  requirements: { requirements: 'R' },
  design: { design: 'D', adr: 'A', tech_rationale: 'T' },
  claude_md: { claude_md: '# C' },
  scaffold: { scaffold: [{ path: 'a.ts', content: 'x' }] },
};
let overrides: Partial<Record<StageKey, Record<string, unknown>>> = {};
const stageOf = (o: AIRequestOptions): StageKey =>
  (Object.keys(STAGE_PROMPTS) as StageKey[]).find((k) => STAGE_PROMPTS[k] === o.systemPrompt)!;
const defaultReply = async (o: AIRequestOptions): Promise<AIResponse> => {
  const k = stageOf(o);
  return { content: JSON.stringify({ ...STAGE_DEFAULTS[k], ...overrides[k] }), tokensUsed: 0 };
};

const send = mock(defaultReply);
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
  send.mockReset();
  send.mockImplementation(defaultReply);
  overrides = {};
  checkThrows = false;
});

describe('generateDocumentPackage', () => {
  it('hands stage 1 the same message, model and CLI cap as before, with its own prompt', async () => {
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
    expect(send.mock.calls).toHaveLength(4);
    expect(send.mock.calls[0]).toEqual([
      {
        provider: 'claude',
        model: 'claude-sonnet-5',
        messages: [{ role: 'user', content: userMessage }],
        systemPrompt: STAGE_PROMPTS.requirements,
        timeoutMs: 600_000,
      },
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
    send.mockImplementation(async () => {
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
    it('generateDocumentPackage never returns AI score for requirements without features', async () => {
      // Replaced input: the model claims 99 and the requirements hold zero features.
      overrides = { requirements: { score: 99 }, scaffold: { scaffold: [] } };
      const noScaffold = await generateDocumentPackage(body, allow);
      overrides = { requirements: { score: 99 } };
      const withScaffold = await generateDocumentPackage(body, allow);

      // Same check, same documents: the model's claimed 99 plays no part (-20 without scaffold).
      expect(noScaffold.score).toBe(scoreDocumentPackage(DOCS, 0).score);
      expect(withScaffold.score).toBe(scoreDocumentPackage(DOCS, 1).score);
      expect(withScaffold.score - noScaffold.score).toBe(20);
      for (const r of [noScaffold, withScaffold]) {
        expect(r.score).not.toBe(99);
        expect(r.score).not.toBe(95);
        expect(r).not.toHaveProperty('scoreCheckError');
        expect(r.degraded).toBeUndefined();
      }
    });

    it('keeps the former 65/85 scores for a one-error document set', async () => {
      // A readable stage-1 answer with exactly one consistency error (no
      // assumptions section): 100 - 15 = 85, and 65 without a scaffold.
      const requirements = [
        '# 機能要件',
        '- [F-01] 機能',
        '# 受け入れ基準',
        '- [F-01] Given a When b Then c',
        '- [F-01] Given a When b Then d',
        '- [F-01] Given a When b Then e',
        '# 画面導線',
        '- [F-01] `/x` の ボタンを押す → 結果',
      ].join('\n');
      overrides = {
        requirements: { requirements },
        design: { design: 'F-01 を満たす', adr: 'F-01' },
      };
      const withScaffold = await generateDocumentPackage(body, allow);
      overrides = { ...overrides, scaffold: { scaffold: [] } };
      const noScaffold = await generateDocumentPackage(body, allow);

      expect(withScaffold.score).toBe(85);
      expect(noScaffold.score).toBe(65);
      expect(withScaffold.degraded).toBeUndefined();
    });

    it('keeps independent fixed scores for known documents', async () => {
      // NOTE: The former fixed 65/85 came from an empty requirements document, which
      // stage 1 now rejects as unreadable. 'R'/'D'/'A' carry three consistency
      // errors (100 - 45), and the empty scaffold costs a further 20.
      const full = await generateDocumentPackage(body, allow);
      overrides = { scaffold: { scaffold: [] } };
      const empty = await generateDocumentPackage(body, allow);

      expect(full.score).toBe(55);
      expect(empty.score).toBe(35);
    });

    it('generateDocumentPackage does not default a missing AI score to 95', async () => {
      const result = await generateDocumentPackage(body, allow);

      expect(result.score).toBe(scoreDocumentPackage(DOCS, 1).score);
      expect(result.score).not.toBe(95);
    });

    it('generateDocumentPackage keeps fallback score 20 on AI failure', async () => {
      send.mockImplementation(async () => {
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

      const result = await generateDocumentPackage(body, allow);

      expect(result.score).toBe(0);
      expect(result.scoreCheckError).toBe('check down');
      expect(result.degraded).toBeUndefined();
      expect(result).not.toHaveProperty('degradedReason');
    });

    it('does not ask the model to grade itself', () => {
      for (const prompt of Object.values(STAGE_PROMPTS)) {
        expect(prompt).not.toContain('95点以上');
        expect(prompt).not.toContain('"score"');
      }
    });
  });

  it('accepts a message of exactly 100,000 characters', async () => {
    await generateDocumentPackage({ ...body, reviewAnswers: 'x' }, allow);
    const base = send.mock.calls[0][0].messages[0].content.length - 1;

    await generateDocumentPackage({ ...body, reviewAnswers: 'x'.repeat(100_000 - base) }, allow);

    expect(send.mock.calls[4][0].messages[0].content).toHaveLength(100_000);
  });
});
