/**
 * generate-document-package-stages.test
 *
 * Pins the four-stage boundary table through the production entry point
 * (generateDocumentPackage); only the model call is replaced.
 */
import { beforeEach, describe, expect, it, mock } from 'bun:test';
import { aiClientStub } from '../../tests/helpers/ai-client-stub';
import type { AIRequestOptions, AIResponse } from '../../utils/ai-client/types';
import type { ClaudeMdRequest } from './document-package-prompt';
import { STAGE_PROMPTS, type StageKey } from './document-package-stage-prompts';
import { buildFallbackResponse } from './fallback-package';

type Step = string | Error | 'hang';
const GOOD: Record<StageKey, string> = {
  requirements: JSON.stringify({ requirements: 'REQ-FULL\n- [F-01] 機能\n行2' }),
  design: JSON.stringify({ design: 'DESIGN-FULL\n行2', adr: 'ADR-FULL', tech_rationale: 'TR' }),
  claude_md: JSON.stringify({ claude_md: 'CLAUDE-FULL' }),
  scaffold: JSON.stringify({ scaffold: [{ path: 'package.json', content: '{}' }] }),
};
const BAD = 'これはJSONではありません';
/** CLAUDE-FULL with the two sections the system appends for a scriptless scaffold. */
const CLAUDE_OUT = [
  'CLAUDE-FULL',
  '',
  '# Development Commands',
  '',
  '依存は rapitas が用意する。担当は install を実行しない。',
  '',
  '# Git Policy',
  '',
  '- ブランチの基点は `develop`。PR は `develop` 向けに作る。',
  '- マージは検査の通過後に rapitas が行う。',
  '- コミット規約: feat / fix / docs / refactor / test / chore（imperative mood・英語）',
].join('\n');

/** Per-stage queues of answers; an empty queue answers well. */
let script: Partial<Record<StageKey, Step[]>> = {};
let clock = 0;
let onCall: (stage: StageKey) => void = () => {};
const calls: { stage: StageKey; options: AIRequestOptions }[] = [];

const stageOf = (o: AIRequestOptions): StageKey =>
  (Object.keys(STAGE_PROMPTS) as StageKey[]).find((k) => STAGE_PROMPTS[k] === o.systemPrompt)!;

const send = mock(async (o: AIRequestOptions): Promise<AIResponse> => {
  const stage = stageOf(o);
  calls.push({ stage, options: o });
  onCall(stage);
  const step = script[stage]?.shift() ?? GOOD[stage];
  if (step === 'hang') await new Promise(() => {});
  if (step instanceof Error) throw step;
  return { content: step as string, tokensUsed: 0 };
});
mock.module('../../utils/ai-client', () => aiClientStub({ sendAIMessage: send }));

const { generateDocumentPackage } = await import('./generate-document-package');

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
const template = buildFallbackResponse(body.proposal, body.plat, body.scale);
const stagesCalled = () => calls.map((c) => c.stage);
const opts = (allowAiCall: () => boolean = () => true) => ({ allowAiCall });

beforeEach(() => {
  send.mockClear();
  script = {};
  calls.length = 0;
  clock = 0;
  onCall = () => {};
});

describe('generateDocumentPackage: 境界の表', () => {
  it('all four stages succeed without degraded', async () => {
    const r = await generateDocumentPackage(body, opts());

    expect(stagesCalled()).toEqual(['requirements', 'design', 'claude_md', 'scaffold']);
    expect(r.degraded).toBeUndefined();
    expect(r).not.toHaveProperty('degradedReason');
    expect(r).toMatchObject({
      requirements: 'REQ-FULL\n- [F-01] 機能\n行2',
      design: 'DESIGN-FULL\n行2',
      adr: 'ADR-FULL',
      tech_rationale: 'TR',
      claude_md: CLAUDE_OUT,
      scaffold: [{ path: 'package.json', content: '{}' }],
    });
  });

  it.each(['requirements', 'design', 'claude_md', 'scaffold'] as StageKey[])(
    'retries only the failed stage once (%s)',
    async (stage) => {
      script = { [stage]: [BAD] };

      const r = await generateDocumentPackage(body, opts());

      expect(calls).toHaveLength(5);
      expect(stagesCalled().filter((s) => s === stage)).toHaveLength(2);
      expect(r.degraded).toBeUndefined();
    },
  );

  it('stage 1 failure falls back whole and stops', async () => {
    script = { requirements: [BAD, BAD] };

    const r = await generateDocumentPackage(body, opts());

    expect(stagesCalled()).toEqual(['requirements', 'requirements']);
    expect(r).toEqual({
      ...template,
      degraded: true,
      degradedReason: 'AIの応答を4文書JSONとして解釈できませんでした',
    });
  });

  it('stage 2 failure replaces design and adr only', async () => {
    script = { design: [BAD, BAD] };

    const r = await generateDocumentPackage(body, opts());

    expect(r).toMatchObject({
      design: template.design,
      adr: template.adr,
      tech_rationale: template.tech_rationale,
      requirements: 'REQ-FULL\n- [F-01] 機能\n行2',
      claude_md: CLAUDE_OUT,
      degraded: true,
    });
    expect(r.degradedReason).toContain('設計書・ADR');
    expect(r.degradedReason).not.toContain('CLAUDE.md');
    // Later stages read the template design that replaced the failed one.
    const stage3 = calls.find((c) => c.stage === 'claude_md')!;
    const stage4 = calls.find((c) => c.stage === 'scaffold')!;
    expect(stage3.options.messages[0].content).toContain(template.design);
    expect(stage4.options.messages[0].content).toContain(template.design);
  });

  it('stage 3 failure replaces claude_md only', async () => {
    script = { claude_md: [BAD, BAD] };

    const r = await generateDocumentPackage(body, opts());

    expect(r.claude_md).toBe(template.claude_md);
    expect(r.design).toBe('DESIGN-FULL\n行2');
    expect(r.degraded).toBe(true);
    expect(r.degradedReason).toContain('CLAUDE.md');
    expect(r.degradedReason).not.toContain('設計書・ADR');
  });

  it('stage 2 and 3 failure names both', async () => {
    script = { design: [BAD, BAD], claude_md: [BAD, BAD] };

    const r = await generateDocumentPackage(body, opts());

    expect(r.degradedReason).toMatch(/設計書・ADR（.+）／CLAUDE\.md（.+）/);
  });

  it('stage 4 failure yields zero scaffold and keeps documents', async () => {
    script = { scaffold: [BAD, BAD] };

    const r = await generateDocumentPackage(body, opts());
    const ok = await generateDocumentPackage(body, opts());

    expect(r.scaffold).toEqual([]);
    expect(r).toMatchObject({
      requirements: 'REQ-FULL\n- [F-01] 機能\n行2',
      claude_md: CLAUDE_OUT,
    });
    expect(r.degraded).toBe(true);
    expect(r.degradedReason).toContain('雛形（0ファイル。');
    // The zero-file penalty (20) shows in the score.
    expect(ok.score - r.score).toBe(20);
  });

  it('empty scaffold array is accepted', async () => {
    script = { scaffold: [JSON.stringify({ scaffold: [] })] };

    const r = await generateDocumentPackage(body, opts());

    expect(calls).toHaveLength(4);
    expect(r.scaffold).toEqual([]);
    expect(r.degraded).toBeUndefined();
  });

  it('deadline after stage 1 skips remaining stages', async () => {
    onCall = () => {
      clock += 1_000;
    };

    const r = await generateDocumentPackage(body, {
      ...opts(),
      timeoutMs: 1_000,
      now: () => clock,
    });

    expect(stagesCalled()).toEqual(['requirements']);
    expect(r).toMatchObject({
      requirements: 'REQ-FULL\n- [F-01] 機能\n行2',
      design: template.design,
      claude_md: template.claude_md,
      scaffold: [],
      degraded: true,
    });
    expect(r.degradedReason).toMatch(/設計書・ADR.*CLAUDE\.md.*雛形/);
  });

  it('hung call is cut at the remaining time', async () => {
    script = { design: ['hang'] };

    const r = await generateDocumentPackage(body, { ...opts(), timeoutMs: 150 });

    // Stage 1 answers at once; stage 2 hangs until the deadline and is not retried.
    expect(stagesCalled().filter((s) => s === 'design')).toHaveLength(1);
    expect(r.degraded).toBe(true);
    expect(r.degradedReason).toContain('aborted due to timeout');
  });

  it('remaining of exactly zero does not start a stage', async () => {
    const r = await generateDocumentPackage(body, { ...opts(), timeoutMs: 0, now: () => 5 });

    expect(send).not.toHaveBeenCalled();
    expect(r.degraded).toBe(true);
    expect(r.degradedReason).toContain('aborted due to timeout');
  });

  it('each call is capped by the time left, not a fresh 600s', async () => {
    onCall = () => {
      clock += 100_000;
    };

    await generateDocumentPackage(body, { ...opts(), timeoutMs: 620_000, now: () => clock });

    expect(calls.map((c) => c.options.timeoutMs)).toEqual([600_000, 520_000, 420_000, 320_000]);
  });

  it('rate limit rejects once and does not retry', async () => {
    const allow = mock(() => false);

    const r = await generateDocumentPackage(body, opts(allow));

    expect(allow).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
    expect(r).toMatchObject({
      degraded: true,
      degradedReason:
        'バックエンドがエラーを返しました: リクエストが多すぎます。しばらくしてから再試行してください。',
    });
  });

  it('allowAiCall is called once per generation', async () => {
    const allow = mock(() => true);
    script = { design: [BAD, BAD], scaffold: [BAD] };

    await generateDocumentPackage(body, opts(allow));

    expect(calls.length).toBeGreaterThan(4);
    expect(allow).toHaveBeenCalledTimes(1);
  });

  it('oversized message rejects before taking a slot', async () => {
    const allow = mock(() => true);

    const r = await generateDocumentPackage(
      { ...body, reviewAnswers: 'あ'.repeat(100_000) },
      opts(allow),
    );

    expect(allow).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(r.degradedReason).toBe('バックエンドがエラーを返しました: Validation error');
  });

  it('parse tolerates fences and prose; empty and throw fail', async () => {
    script = {
      requirements: ['```json\n' + GOOD.requirements + '\n```'],
      design: ['前置き\n' + GOOD.design + '\n以上'],
      claude_md: ['', new Error('down')],
    };

    const r = await generateDocumentPackage(body, opts());

    expect(r.requirements).toContain('REQ-FULL');
    expect(r.design).toContain('DESIGN-FULL');
    // Empty answer, then a throw: both attempts fail, so the template replaces it.
    expect(r.claude_md).toBe(template.claude_md);
    expect(r.degradedReason).toContain('CLAUDE.md');
  });

  it('missing adr is tolerated', async () => {
    script = { design: [JSON.stringify({ design: 'D2' })] };

    const r = await generateDocumentPackage(body, opts());

    expect(calls).toHaveLength(4);
    expect(r).toMatchObject({ design: 'D2', adr: '', tech_rationale: '' });
    expect(r.degraded).toBeUndefined();
  });
});

describe('generateDocumentPackage: 前の段階の出力の全文が入る', () => {
  it('feeds stages 2 to 4 the earlier output whole', async () => {
    await generateDocumentPackage(body, opts());
    const text = (stage: StageKey) =>
      calls.find((c) => c.stage === stage)!.options.messages[0].content;
    const req = 'REQ-FULL\n- [F-01] 機能\n行2';
    const design = 'DESIGN-FULL\n行2';

    expect(text('requirements')).not.toContain('REQ-FULL');
    expect(text('design')).toContain(req);
    expect(text('claude_md')).toContain(req);
    expect(text('claude_md')).toContain(design);
    expect(text('scaffold')).toContain(design);
    // The elicited facts stay in every stage's input.
    for (const stage of ['design', 'claude_md', 'scaffold'] as StageKey[]) {
      expect(text(stage)).toContain('アプリ名: 名前');
    }
  });
});
