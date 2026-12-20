/**
 * spec-generator-style.test
 *
 * Holds the wizard to the app-wide look (task 2069): no colour literal or bespoke
 * stylesheet in the product code, and the first screen laid out as the chosen mock.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import jaMessages from '../../../../../messages/fragments/ja/30-specGenerator.json';

vi.mock('lucide-react', async (importOriginal) => {
  const { buildLucideMock } = await import('@/__tests__/helpers/lucide-react-mock');
  return buildLucideMock(importOriginal);
});
vi.mock('../setup-target-fields', () => ({ SetupTargetFields: () => null }));

const wizardState = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
vi.mock('../../_hooks/useWizard', () => ({ useWizard: () => wizardState.current }));

const { default: Page } = await import('../../page');

afterEach(cleanup);

const ROOT = resolve(__dirname, '../..');

/** Every product source file of the wizard, tests excluded. */
function productSources(dir: string = ROOT): { path: string; text: string }[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : productSources(path);
    if (!/\.tsx?$/.test(entry.name) || /\.test\./.test(entry.name)) return [];
    return [{ path, text: readFileSync(path, 'utf8') }];
  });
}

/** "file: match" for every occurrence of the pattern in the product code. */
const offences = (pattern: RegExp) =>
  productSources().flatMap(({ path, text }) =>
    (text.match(pattern) ?? []).map((m) => `${path.slice(ROOT.length + 1)}: ${m}`),
  );

describe('製品コード', () => {
  it('製品コードに色の直書きがない', () => {
    expect(productSources().length).toBeGreaterThan(0);
    expect(offences(/#[0-9a-fA-F]{3,8}\b|rgba?\(/g)).toEqual([]);
  });

  it('独自のスタイルシートと旧クラスが残っていない', () => {
    expect(offences(/GLOBAL_CSS|<style>|cmd-gen|var\(--/g)).toEqual([]);
    expect(
      offences(
        /className=[{"'`][^\n]*(?<![\w-])(btn(-p|-g|-outline)?|card|tag|spin|codebox)(?![\w-])/g,
      ),
    ).toEqual([]);
  });
});

const t = (key: string) => key;

function renderPhase(phase: string, extra: Record<string, unknown> = {}) {
  wizardState.current = {
    phase,
    topRef: { current: null },
    t,
    answers: { genre: 'game', subs: ['rpg'], elements: [] },
    concept: '',
    dynamicSubs: [],
    proposedOptions: {},
    proposedLoading: {},
    proposedReason: {},
    setPhase: vi.fn(),
    startWithConcept: vi.fn(),
    ...extra,
  };
  return render(<Page />);
}

const proposeButton = () => screen.getByRole('button', { name: '選択肢を提案してもらう' });

/** A disabled Button drops pointer events, which would hide the reason in title. */
const KEEPS_TITLE = 'disabled:pointer-events-auto!';

describe('最初の画面', () => {
  it('page から最初の画面が案の順で描画される', () => {
    const setPhase = vi.fn();
    const startWithConcept = vi.fn();
    const { container } = renderPhase('intro', { concept: 'x', setPhase, startWithConcept });

    const heading = screen.getByRole('heading', { level: 1 });
    expect(heading.textContent).toBe('wizardLabel');
    expect(heading.nextElementSibling?.textContent).toBe('heroSubtitle');
    expect(jaMessages.specGenerator.wizardLabel).toBe('プロジェクト仕様の生成');
    expect(container.textContent).not.toContain('heroTitle');
    expect(screen.getByTestId('FileCog-icon')).toBeTruthy();

    expect(container.querySelector('textarea')?.getAttribute('rows')).toBe('7');
    const actions = proposeButton().parentElement!;
    expect(actions.className).toContain('justify-end');
    expect(Array.from(actions.children).map((b) => b.textContent)).toEqual([
      '選択肢を提案してもらう',
      '定番から選ぶ',
    ]);

    const aside = container.querySelector('aside')!;
    for (const key of ['heroDescription', 'heroHighlight', 'heroPerfect', 'heroDocSet']) {
      expect(aside.textContent).toContain(key);
    }
    expect(aside.textContent).toContain('heroSuffix');
    expect(Array.from(aside.querySelectorAll('li')).map((li) => li.textContent)).toEqual([
      'tagDeepDive',
      'tagAiPropose',
      'tagAutoTech',
      'tagBehavior',
    ]);

    fireEvent.click(screen.getByRole('button', { name: '定番から選ぶ' }));
    expect(setPhase).toHaveBeenCalledWith('genre');
    fireEvent.click(proposeButton());
    expect(startWithConcept).toHaveBeenCalledTimes(1);
  });

  it('説明文の改行は日本語の間では空白にせず、英語では区切りを保つ', () => {
    const describe_ = (text: string) =>
      renderPhase('intro', {
        t: (k: string) => (k === 'heroDescription' ? text : k),
      }).container.querySelector('aside p')!.textContent;
    expect(describe_('アプリの\nコンセプト')).toContain('アプリのコンセプト');
    cleanup();
    expect(describe_('app\npropose')).toContain('app\npropose');
  });

  it('題材が空白だけなら提案ボタンは無効で説明を持つ', () => {
    for (const concept of ['', ' 　\n ']) {
      renderPhase('intro', { concept });
      expect(proposeButton()).toHaveProperty('disabled', true);
      expect(proposeButton()).toHaveProperty('title', '上の欄に書くと提案できます');
      expect(proposeButton().className).toContain(KEEPS_TITLE);
      cleanup();
    }
  });

  it('題材があれば提案ボタンは有効になる', () => {
    renderPhase('intro', { concept: 'あ' });
    expect(proposeButton()).toHaveProperty('disabled', false);
    expect(proposeButton().getAttribute('title')).toBeNull();
  });
});

describe('2 画面目以降の共通の見た目', () => {
  it('選択中の選択肢は indigo で示す', () => {
    renderPhase('sub');
    const card = screen.getByText('sub_game_rpg').closest('[data-selected]')!;
    expect(card.getAttribute('data-selected')).toBe('true');
    expect(card.className).toContain('border-indigo-500');
    const other = screen.getByText('sub_game_action').closest('[data-selected]')!;
    expect(other.className).not.toContain('border-indigo-500');
  });

  it('生成中の段階は透明なまま残らない', () => {
    const { container } = renderPhase('generating');
    expect(container.innerHTML).not.toMatch(/opacity-0(?![.\d])|opacity:\s*0(?![.\d])/);
  });

  it('再生成とテーマ作成の無効ボタンも説明を出し続ける', () => {
    renderPhase('review', {
      review: {
        findings: [],
        questions: [{ id: 'q', question: 'Q', impact: '', options: [] }],
        implementable: true,
      },
      reviewAnswers: {},
    });
    const regenerate = screen.getByRole('button', { name: 'reviewRegenerate' });
    expect(regenerate.className).toContain(KEEPS_TITLE);
    expect(regenerate.className).toContain('bg-indigo-600');
    cleanup();

    renderPhase('result', {
      result: { tech_rationale: '', score: 1, claude_md: 'x', degraded: true },
      setupPhase: 'idle',
      agentTargetId: 'claude',
      history: [],
    });
    const create = screen.getByRole('button', { name: 'createTheme' });
    expect(create).toHaveProperty('disabled', true);
    expect(create).toHaveProperty('title', 'degradedBlocked');
    expect(create.className).toContain(KEEPS_TITLE);
    expect(create.className).toContain('bg-indigo-600');
  });
});
