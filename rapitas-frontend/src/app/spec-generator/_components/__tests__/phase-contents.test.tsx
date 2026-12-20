/**
 * phase-contents.test
 *
 * Pins the wording and the input fields of every screen after the first, rendered
 * through page.tsx. The restyle (task 2069) must not change any of them.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react';

vi.mock('lucide-react', async (importOriginal) => {
  const { buildLucideMock } = await import('@/__tests__/helpers/lucide-react-mock');
  return buildLucideMock(importOriginal);
});

const wizardState = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
vi.mock('../../_hooks/useWizard', () => ({ useWizard: () => wizardState.current }));

const { default: Page } = await import('../../page');
const { GENRES, SUB_GENRES, ELEMENTS, PLATFORMS, CONTEXT_FIELDS } =
  await import('../../_utils/constants');
const { SetupTargetFields } = await import('../setup-target-fields');
const { GenerationHistory } = await import('../generation-history');
const { DegradedNotice } = await import('../degraded-notice');

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const t = (key: string) => key;

/** Renders page.tsx in the given phase with a minimal wizard state. */
function renderPhase(phase: string, extra: Record<string, unknown> = {}) {
  wizardState.current = {
    phase,
    topRef: { current: null },
    t,
    answers: { genre: 'game', subs: [], elements: [] },
    concept: '',
    dynamicSubs: [],
    dynamicElements: [],
    proposedOptions: {},
    proposedLoading: {},
    proposedReason: {},
    localPlatform: null,
    localScale: null,
    localPrio: null,
    proposals: [],
    aiErrorMessage: '',
    pickedProp: null,
    projectContext: {},
    review: null,
    reviewAnswers: {},
    reviewRound: 1,
    maxReviewRounds: 3,
    changeConcept: vi.fn(),
    ...extra,
  };
  return render(<Page />);
}

/** Every input/textarea as "type|id|placeholder|aria-label". */
const fields = (root: ParentNode) =>
  Array.from(root.querySelectorAll('input, textarea')).map((e) =>
    ['type', 'id', 'placeholder', 'aria-label'].map((a) => e.getAttribute(a) ?? '').join('|'),
  );

const has = (root: HTMLElement, ...texts: string[]) => {
  for (const text of texts) expect(root.textContent).toContain(text);
};

describe('各選択画面', () => {
  it('page から各選択画面の文言が描画される', () => {
    const genre = renderPhase('genre', { concept: '題材X' });
    has(genre.container, 'genreTitle', 'genreSub', '1 / 6', 'お題', '題材X', '変更');
    has(genre.container, ...GENRES.map((g) => `genre_${g.id}`));
    expect(fields(genre.container)).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: '変更' }));
    expect(fields(genre.container)).toEqual(['text|||お題']);
    cleanup();

    const sub = renderPhase('sub');
    has(sub.container, 'subTitle', 'subSub', '2 / 6', 'back', 'next', 'addCustom');
    has(sub.container, ...SUB_GENRES.game.map((s) => `sub_game_${s.id}`));
    expect(fields(sub.container)).toEqual(['text||customSubPlaceholder|']);
    cleanup();

    const elements = renderPhase('elements');
    has(elements.container, 'elementsTitle', 'elementsSub', '3 / 6', 'back', 'next', 'addCustom');
    has(elements.container, ...ELEMENTS.map((e) => `elem_${e.id}`));
    expect(fields(elements.container)).toEqual(['text||customElementPlaceholder|']);
    cleanup();

    const platform = renderPhase('platform');
    has(platform.container, 'platformTitle', '4 / 6', 'platformQuestion', 'scaleQuestion');
    has(platform.container, 'priorityQuestion', 'back', 'proposeWithAi');
    has(platform.container, ...PLATFORMS.map((p) => `plat_${p.id}_desc`));
    expect(fields(platform.container)).toEqual([]);
  });

  it('提案がある画面の見出しと理由を描画する', () => {
    const { container } = renderPhase('genre', {
      proposedOptions: { genre: [{ id: 'ai_x', icon: 'Bot', label: '提案A' }] },
    });
    has(container, 'お題に合わせた提案', '提案A', '定番から選ぶ');
    cleanup();
    const degraded = renderPhase('genre', { proposedReason: { genre: '理由。' } });
    has(degraded.container, '理由。', '定番の選択肢から選べます。');
    cleanup();
    const loading = renderPhase('elements', { proposedLoading: { elements: true } });
    has(loading.container, 'お題に合わせた選択肢を考えています…', 'この題材に効く機能要素');
    has(loading.container, '定番の要素');
  });
});

const proposal = {
  id: 1,
  name: 'アプリA',
  tagline: '一言A',
  concept: '概要A',
  unique: '独自A',
  difficulty: 'easy',
  tech_hint: ['Next.js'],
};

const review = {
  findings: [{ code: 'x', severity: 'error', message: '指摘A' }],
  questions: [{ id: 'q1', question: '質問A', impact: '影響A', options: ['案1'] }],
  implementable: false,
  degradedReason: '縮退理由',
};

describe('後半の各画面', () => {
  it('page から後半の各画面の文言が描画される', () => {
    const proposing = renderPhase('proposing');
    has(proposing.container, 'proposingTitle', 'proposingDescription');
    cleanup();

    const generating = renderPhase('generating');
    has(generating.container, 'generatingTitle');
    has(generating.container, ...[1, 2, 3, 4, 5].map((n) => `generatingStep${n}`));
    cleanup();

    const proposals = renderPhase('proposals', { proposals: [proposal] });
    has(proposals.container, 'STEP 5 / 5', 'proposalsTitle', 'proposalsDescription', 'アプリA');
    has(proposals.container, '一言A', '概要A', '独自A', 'Next.js', 'difficultyEasy');
    has(proposals.container, 'otherProposals', 'generateClaudeMd');
    expect(fields(proposals.container)).toEqual([]);
    cleanup();

    const context = renderPhase('context', { pickedProp: proposal });
    has(context.container, 'contextTitle', 'contextSubtitle', '5 / 6', 'アプリA');
    has(context.container, 'contextProgress', 'contextGenerate');
    has(context.container, ...CONTEXT_FIELDS.map((k) => `contextField_${k}`));
    expect(fields(context.container)).toEqual(
      CONTEXT_FIELDS.map((k) => `text|ctx-${k}|contextHint_${k}|`),
    );
    cleanup();

    const reviewScreen = renderPhase('review', { review });
    has(reviewScreen.container, 'reviewTitle', 'reviewSubtitle', '6 / 6', 'reviewFindingsHeading');
    has(reviewScreen.container, '指摘A', 'reviewQuestionsHeading', '質問A', '影響A', '案1');
    has(reviewScreen.container, 'reviewProgress', '縮退理由', '壁打ち 1 / 3 回目。');
    has(reviewScreen.container, 'reviewRegenerate', 'reviewAccept');
    expect(fields(reviewScreen.container)).toEqual(['text|review-q1|reviewAnswerHint|質問A']);
    expect(screen.getByRole('button', { name: 'reviewRegenerate' })).toHaveProperty(
      'title',
      'reviewRegenerateDisabled',
    );
  });

  it('案が0件でも文言と再試行が変わらない', () => {
    const failed = renderPhase('proposals', { aiErrorMessage: '失敗A' });
    has(failed.container, '失敗A', 'retry');
    expect(failed.container.textContent).not.toContain('proposalsEmpty');
    cleanup();
    const empty = renderPhase('proposals');
    has(empty.container, 'proposalsEmpty', 'retry');
  });

  it('改行を含む題名の表示を保つ', () => {
    renderPhase('genre', { t: (k: string) => (k === 'genreTitle' ? '長い題名の\n二行目' : k) });
    const title = screen.getByRole('heading', { level: 2 });
    expect(title.textContent).toBe('長い題名の\n二行目');
    const preLine =
      title.className.includes('whitespace-pre-line') || title.style.whiteSpace === 'pre-line';
    expect(preLine).toBe(true);
  });
});

describe('結果画面の部品', () => {
  it('出力先、履歴、縮退の文言と入力欄を保つ', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify([{ id: 1, name: '開発', mode: 'development' }])),
    );
    const setup = render(
      <SetupTargetFields
        categoryId={null}
        onSetCategoryId={vi.fn()}
        basePath=""
        onSetBasePath={vi.fn()}
      />,
    );
    await act(async () => {});
    has(setup.container, 'カテゴリ', '開発', '未選択なら「開発」になります。');
    has(setup.container, '出力先フォルダ', 'このフォルダ直下に');
    expect(fields(setup.container)).toEqual([
      'text|scaffold-base-path|空欄なら ~/Projects|出力先フォルダ',
    ]);

    const entry = (round: number) => ({ round, result: { requirements: '' } }) as never;
    const history = render(<GenerationHistory history={[entry(1), entry(2)]} onSelect={vi.fn()} />);
    has(history.container, '生成履歴', '選び直しても再生成は走りません。');
    has(history.container, '1 版目', '2 版目', '（表示中）', 'この版に戻す');

    const degraded = render(<DegradedNotice reason="時間切れ" />);
    has(degraded.container, 'AI生成に失敗したため、テンプレートの雛形を表示しています', '時間切れ');
    expect(degraded.getByRole('alert')).toBeTruthy();
  });
});
