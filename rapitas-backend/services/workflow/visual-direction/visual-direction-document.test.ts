/**
 * visual-direction-document.test
 *
 * The checks on the style fields a model returns, and the two documents built
 * from the chosen style (task 2061).
 */
import { describe, it, expect } from 'bun:test';
import { installMocks, modelAnswer, style } from './visual-direction.test-helpers';

installMocks();
const { readVisualStyle } = await import('./visual-direction-style');
const { readStyleFields } = await import('./visual-direction-render');
const { buildVisualMd, buildVisualCss } = await import('./visual-direction-document');

const ok = (variant: 1 | 2 | 3, over: Record<string, unknown>) =>
  readVisualStyle({ ...style(variant), ...over }, variant).ok;
const colors = style(1).colors as Record<string, string>;
const buttons = style(1).buttons as Record<string, string>;

describe('style checks', () => {
  it('accepts a model answer fence', () => {
    expect(readStyleFields(modelAnswer(2), 2).ok).toBe(true);
  });

  it('accepts values at the limits', () => {
    expect(ok(1, { fontSize: 17 })).toBe(true);
    expect(ok(1, { fontSize: 18 })).toBe(true);
    expect(ok(3, { fontSize: 13 })).toBe(true);
    expect(ok(1, { radius: 0 })).toBe(true);
    expect(ok(1, { radius: 24 })).toBe(true);
    expect(ok(1, { fitReason: 'あ'.repeat(120) })).toBe(true);
  });

  it('refuses one past the limits', () => {
    expect(ok(1, { fontSize: 19 })).toBe(false);
    expect(ok(1, { fontSize: 16 })).toBe(false);
    expect(ok(3, { fontSize: 12 })).toBe(false);
    expect(ok(2, { spaceUnit: 12 })).toBe(false);
    expect(ok(1, { radius: -1 })).toBe(false);
    expect(ok(1, { radius: 25 })).toBe(false);
    expect(ok(1, { fitReason: 'あ'.repeat(121) })).toBe(false);
    expect(ok(1, { fitReason: '　' })).toBe(false);
    expect(ok(1, { fitReason: 'a\nb' })).toBe(false);
    expect(ok(1, { fontSize: '17px' })).toBe(false);
  });

  it('rejects values that could break the css', () => {
    for (const primary of ['red', '#fff', '#00000g', '#000000;', 'url(x)']) {
      expect(ok(1, { colors: { ...colors, primary } })).toBe(false);
    }
    for (const fontFamily of ['a; }', 'a{', 'url(x)', '"open', 'a\nb', '', 'a'.repeat(201)]) {
      expect(ok(1, { fontFamily })).toBe(false);
    }
  });

  it('requires all eight colors and four button places, confirm and cancel apart', () => {
    const { danger: _danger, ...seven } = colors;
    expect(ok(1, { colors: seven })).toBe(false);
    expect(ok(1, { buttons: { ...buttons, primaryAction: 'center' } })).toBe(false);
    expect(ok(1, { buttons: { ...buttons, dialogCancel: 'right' } })).toBe(false);
    expect(ok(1, { buttons: null })).toBe(false);
  });
});

describe('documents', () => {
  const read = readVisualStyle(style(1), 1);
  const choice = {
    round: 1,
    mockId: 'mock-1',
    system: 'Primer',
    summary: '特徴1',
    style: read.ok ? read.style : (undefined as never),
    comments: [{ text: 'ボタンを大きく', target: null }],
  };

  it('writes colors, type, spacing, radius, the four button places and the comment', () => {
    const md = buildVisualMd(choice);
    for (const word of [
      'Primer',
      '特徴1',
      '#0017c1',
      'Noto Sans JP',
      '17px',
      '12px',
      '8px',
      'フォームの送信: 右',
      'ダイアログの確定: 右',
      'ダイアログの取り消し: 左',
      '画面の主な操作: 左',
      'docs/design/visual.css',
      'ボタンを大きく',
    ]) {
      expect(md).toContain(word);
    }
  });

  it('writes css variables for colors, type, spacing and radius', () => {
    const css = buildVisualCss(choice);
    expect(css.startsWith(':root {')).toBe(true);
    for (const line of [
      '--color-primary: #0017c1;',
      '--color-on-primary: #ffffff;',
      '--font-family: "Noto Sans JP", sans-serif;',
      '--font-size-base: 17px;',
      '--space-unit: 12px;',
      '--radius: 8px;',
    ]) {
      expect(css).toContain(line);
    }
  });
});
