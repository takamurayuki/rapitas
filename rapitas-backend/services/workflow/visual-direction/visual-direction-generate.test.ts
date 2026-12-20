/**
 * visual-direction-generate.test
 *
 * The input of the three directions, the question it produces, rejections,
 * failures and stale rounds (task 2061).
 */
import { describe, it, expect, mock, beforeEach } from 'bun:test';
import {
  SCREEN_HTML,
  installMocks,
  resetState,
  state,
  uiTask,
} from './visual-direction.test-helpers';

installMocks();
const realMockQuestion = require('../screen-mock/screen-mock-question') as Record<string, unknown>;
mock.module('../screen-mock/screen-mock-question', () => ({
  ...realMockQuestion,
  MOCK_GENERATION_TIMEOUT_MS: 50,
}));
const { askVisualDirection } = await import('./visual-direction-generate');
const { parseQuestionOptionsBlock } = await import('../question-options-parser');

const run = (round = 1, rejections: { round: number; reason: string }[] = []) =>
  askVisualDirection(10, { round, fromStatus: 'draft', rejections, previous: [] });
const lastMeta = () => JSON.parse(state.transitions[state.transitions.length - 1].metadata);
const question = () => state.questions.get(10) ?? '';

beforeEach(() => {
  resetState();
  state.tasks.push(uiTask(10, { workflowStatus: 'awaiting_question' }));
  state.docs['requirements.md'] =
    '# 概要\n家計簿。\n\n# ユーザーストーリー\n主婦がスマホで台所で使う。\n\n# 非機能要件\n対応端末: スマホ\n';
});

describe('askVisualDirection', () => {
  it('puts the three requirement sections into the input', async () => {
    await run();
    expect(state.prompts).toHaveLength(3);
    for (const word of ['家計簿。', '主婦がスマホで台所で使う。', '対応端末: スマホ', '推測']) {
      expect(state.prompts[0]).toContain(word);
    }
  });

  it('reads CRLF sections', async () => {
    state.docs['requirements.md'] = '# 概要\r\nCRLFの概要\r\n\r\n# 非機能要件\r\n端末\r\n';
    await run();
    expect(state.prompts[0]).toContain('CRLFの概要');
  });

  it('missing requirement sections are marked unconfirmed', async () => {
    state.docs['requirements.md'] = '# 概要\n\n';
    await run();
    expect(state.prompts[0].split('未確認(requirements.md に記載がありません)')).toHaveLength(4);
  });

  it('shows the base system, the trait and the fit reason of each of the three', async () => {
    await run();
    const q = question();
    expect(q).toContain('| 案 | 土台 | 特徴 | 合う理由 |');
    for (const word of ['デジタル庁デザインシステム', 'GOV.UK Design System', 'Material Design']) {
      expect(q).toContain(word);
    }
    for (const n of [1, 2, 3]) expect(q).toContain(`| 特徴${n} | 理由${n} |`);
    expect(q).toContain('```json:screen-mocks');
    const block = parseQuestionOptionsBlock(q)!.questions[0];
    expect(block.id).toBe('screen-mock-r1');
    expect(block.options.map((o) => o.key)).toEqual(['mock-1', 'mock-2', 'mock-3', 'none']);
    expect(block.options.every((o) => o.requiresOperatorAction === true)).toBe(true);
  });

  it('puts every rejection reason into the next round', async () => {
    await run(2, [{ round: 1, reason: 'もっと明るく' }]);
    expect(state.prompts[0]).toContain('もっと明るく');
    expect(lastMeta().round).toBe(2);
  });

  it('rejects values that could break the css', async () => {
    state.styleOverride = (v) => (v === 2 ? { fontFamily: 'x; }' } : {});
    await run();
    expect(lastMeta().state).toBe('failed');
  });

  it('refuses a duplicated main color', async () => {
    const same = { background: '#ffffff', surface: '#ffffff', text: '#000000', muted: '#000000' };
    const rest = { primary: '#111111', onPrimary: '#ffffff', border: '#000000', danger: '#ff0000' };
    state.styleOverride = () => ({ colors: { ...same, ...rest } });
    await run();
    expect(lastMeta().state).toBe('failed');
  });

  it('a failed generation asks to regenerate', async () => {
    state.failModel = true;
    await run();
    expect(lastMeta().state).toBe('failed');
    const block = parseQuestionOptionsBlock(question())!.questions[0];
    expect(block.options.map((o) => o.key)).toEqual(['regenerate']);
  });

  it('shows the same screen in each of the three checked styles', async () => {
    await run();
    const mocks = lastMeta().mocks as { html: string }[];
    expect(new Set(mocks.map((m) => m.html)).size).toBe(3);
    const shown = [
      ['#0017c1', '17px', '12px'],
      ['#00703c', '15px', '8px'],
      ['#6750a4', '13px', '4px'],
    ];
    mocks.forEach((m, i) => {
      const [primary, font, space] = shown[i];
      expect(m.html.startsWith(SCREEN_HTML)).toBe(true);
      expect(m.html).toContain(`--color-primary: ${primary};`);
      expect(m.html).toContain(`--font-size-base: ${font};`);
      expect(m.html).toContain(`--space-unit: ${space};`);
      expect(m.html).toContain('font-size:var(--font-size-base)');
      expect(m.html).toContain(
        'button[data-place="primaryAction"]{margin-left:0;margin-right:auto}',
      );
    });
  });

  it('refuses a screen that carries its own look or lacks a placed button', async () => {
    const bad = [
      `${SCREEN_HTML}<style>button{background:#000}</style>`,
      SCREEN_HTML.replace('<div data-dialog>', '<div data-dialog style="color:red">'),
      SCREEN_HTML.replace('<div data-dialog>', '<div data-dialog hidden>'),
      SCREEN_HTML.replace('data-place="formSubmit"', ''),
      '<!doctype html><p>案</p><!-- button data-place="formSubmit" -->',
      // A comment opener inside an attribute value starts no comment, so the style stays live.
      `${SCREEN_HTML}<p title="<!--"></p><p style="color:red">x</p><p title="-->"></p>`,
    ];
    for (const html of bad) {
      state.styleOverride = () => ({ html });
      await run();
      expect(lastMeta()).toMatchObject({ state: 'failed', failureReason: 'invalid_mock' });
    }
  });

  it('turns a model that never answers into a timeout question', async () => {
    state.hangModel = true;
    await run();
    expect(lastMeta()).toMatchObject({ state: 'failed', failureReason: 'timeout' });
  });

  it('drops a stale round', async () => {
    state.styleOverride = (variant) => {
      if (variant === 1) {
        state.transitions.push({
          id: 99,
          taskId: 10,
          fromStatus: 'awaiting_question',
          toStatus: 'awaiting_question',
          actor: 'system',
          cause: 'visual_direction_question',
          metadata: JSON.stringify({ round: 2, state: 'generating' }),
        });
      }
      return {};
    };
    await run(1);
    expect(state.transitions.filter((t) => t.metadata.includes('"state":"ready"'))).toHaveLength(0);
    expect(question()).not.toContain('json:screen-mocks');
  });
});
