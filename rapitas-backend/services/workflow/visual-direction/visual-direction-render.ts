/**
 * visual-direction-render
 *
 * Reads one direction from a model's answer and applies its checked style to
 * the screen the person is shown (task 2061). The model writes structure only,
 * so what is shown is what gets saved as the project's rules. Not responsible
 * for checking the style values (visual-direction-style.ts).
 */
import { explainGeneratedMock, validateMockHtml } from '../screen-mock/screen-mock-validate';
import {
  BUTTON_KEYS,
  COLOR_KEYS,
  readVisualStyle,
  type Side,
  type Variant,
  type VisualStyle,
} from './visual-direction-style';

const kebab = (name: string) => name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

/**
 * The CSS variable declarations of a style, shared by the shown screen and
 * docs/design/visual.css.
 *
 * @param style - Checked style / 検査済みの設定
 * @returns One declaration per entry / 変数の宣言
 */
export function cssVariables(style: VisualStyle): string[] {
  return [
    ...COLOR_KEYS.map((k) => `--color-${kebab(k)}: ${style.colors[k]};`),
    `--font-family: ${style.fontFamily};`,
    `--font-size-base: ${style.fontSize}px;`,
    `--space-unit: ${style.spaceUnit}px;`,
    `--radius: ${style.radius}px;`,
  ];
}

const sides = (s: Side) =>
  s === 'left' ? 'margin-left:0;margin-right:auto' : 'margin-left:auto;margin-right:0';

function stylesheet(style: VisualStyle): string {
  const { buttons } = style;
  const primary =
    'background:var(--color-primary);color:var(--color-on-primary);border-color:var(--color-primary)';
  const rules = [
    `:root{${cssVariables(style).join('')}}`,
    'html,body{background:var(--color-background);color:var(--color-text);font-family:var(--font-family);font-size:var(--font-size-base)}',
    'body{margin:0;padding:calc(var(--space-unit) * 2)}',
    'h1,h2,h3,h4,h5,h6,p,ul,ol,table,nav,header,footer,label,input,select,textarea,button{margin-block:var(--space-unit)}',
    'section,article,aside,fieldset,[data-dialog]{background:var(--color-surface);border:1px solid var(--color-border);border-radius:var(--radius);padding:var(--space-unit);margin-block:var(--space-unit)}',
    'label{display:block}',
    'input,select,textarea,button{font:inherit;color:var(--color-text);background:var(--color-background);border:1px solid var(--color-border);border-radius:var(--radius);padding:var(--space-unit)}',
    'td,th{border:1px solid var(--color-border);padding:var(--space-unit)}',
    'small,caption,figcaption{color:var(--color-muted)}',
    'a{color:var(--color-primary)}',
    '[data-danger]{color:var(--color-danger)}',
    '[data-dialog]{display:flex;flex-wrap:wrap;gap:var(--space-unit)}',
    '[data-dialog] > :not(button){width:100%}',
    'button[data-place]{display:block;width:fit-content}',
    ...BUTTON_KEYS.map((k) => `button[data-place="${k}"]{${sides(buttons[k])}}`),
    `button[data-place="dialogConfirm"]{order:${buttons.dialogConfirm === 'right' ? 2 : 1}}`,
    `button[data-place="dialogCancel"]{order:${buttons.dialogCancel === 'right' ? 2 : 1}}`,
    ...['formSubmit', 'dialogConfirm', 'primaryAction'].map(
      (k) => `button[data-place="${k}"]{${primary}}`,
    ),
  ];
  return `<style>\n${rules.join('\n')}\n</style>`;
}

// NOTE: A comment or a tag, read left to right in one pass. Removing comments first would let a
// `<!--` inside an attribute value swallow live markup up to the next `-->`.
const TOKEN =
  /<!--[\s\S]*?--!?>|<([a-z][a-z0-9]*)((?:\s+[^\s"'<>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'<>=`]+))?)*)\s*\/?>/gi;
const ATTR = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>=`]+)))?/g;

/** Why a validated screen cannot take the style, or null when it can. */
function screenRefusal(html: string): string | null {
  const placed = new Set<string>();
  for (const [, name, raw] of html.matchAll(TOKEN)) {
    if (!name) continue; // a comment
    if (name.toLowerCase() === 'style') return 'own_style';
    for (const [, attr, a, b, c] of raw.matchAll(ATTR)) {
      const key = attr.toLowerCase();
      if (key === 'style' || key === 'hidden') return 'own_style';
      if (key === 'data-place' && name.toLowerCase() === 'button') placed.add(a ?? b ?? c ?? '');
    }
  }
  return BUTTON_KEYS.every((k) => placed.has(k)) ? null : 'missing_button';
}

const FENCE = /```json[ \t]+screen-mock[^\n]*\n([\s\S]*?)```/gi;

/** One direction read from a model's answer, or why it was refused. */
export type DirectionRead =
  | { ok: true; summary: string; html: string; style: VisualStyle }
  | { ok: false; reason: string };

/**
 * Read one direction from a model's answer: the mock (same checks as a screen
 * mock) plus the style fields in the same fence, applied to the mock.
 *
 * @param text - The model's output / モデルの出力
 * @param variant - Which variant was asked for / 頼んだ案の番号
 * @returns The direction, or the first reason it was refused / 案か最初の拒否理由
 */
export function readStyleFields(text: string, variant: Variant): DirectionRead {
  const mock = explainGeneratedMock(text);
  if (!mock.ok) return mock;
  const body = [...text.matchAll(FENCE)].pop()![1];
  const read = readVisualStyle(JSON.parse(body), variant);
  if (!read.ok) return read;
  const refusal = screenRefusal(mock.mock.html);
  if (refusal) return { ok: false, reason: refusal };
  const html = `${mock.mock.html}${stylesheet(read.style)}`;
  // Checked again: the size limit applies to what is actually shown.
  const shown = validateMockHtml(html);
  return shown.ok
    ? { ok: true, summary: mock.mock.summary, html, style: read.style }
    : { ok: false, reason: `html: ${shown.reason}` };
}
