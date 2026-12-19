/**
 * visual-direction-style
 *
 * The fixed fields one visual direction carries (colors, type, spacing, radius,
 * button places) and the checks that keep them usable as CSS (task 2061).
 * Not responsible for asking the model or for writing documents.
 */
import { MOCK_SUMMARY_MAX } from '../screen-mock/screen-mock-question';

export const COLOR_KEYS = [
  'background',
  'surface',
  'text',
  'muted',
  'primary',
  'onPrimary',
  'border',
  'danger',
] as const;

export const BUTTON_KEYS = [
  'formSubmit',
  'dialogConfirm',
  'dialogCancel',
  'primaryAction',
] as const;

export type Side = 'left' | 'right';
export type Variant = 1 | 2 | 3;

/** The look of one direction; every value is safe to write into CSS. */
export interface VisualStyle {
  colors: Record<(typeof COLOR_KEYS)[number], string>;
  fontFamily: string;
  fontSize: number;
  spaceUnit: number;
  radius: number;
  buttons: Record<(typeof BUTTON_KEYS)[number], Side>;
  fitReason: string;
}

/** Fixed per variant, so the three differ in type size and spacing by construction. */
export const VISUAL_DENSITIES: Record<
  Variant,
  { label: string; fontSize: [number, number]; spaceUnit: number }
> = {
  1: { label: 'ゆったり', fontSize: [17, 18], spaceUnit: 12 },
  2: { label: '標準', fontSize: [15, 16], spaceUnit: 8 },
  3: { label: '詰める', fontSize: [13, 14], spaceUnit: 4 },
};

export const RADIUS_MAX = 24;
export const FONT_FAMILY_MAX = 200;

const DESIGN_SYSTEMS = [
  'デジタル庁デザインシステム',
  'GOV.UK Design System',
  'Material Design',
  'Primer',
];

/**
 * The existing design rules a variant of a round is based on. The code picks it
 * so the three never share one and each is always named.
 *
 * @param round - Round number, from 1 / 回
 * @param variant - 1 to 3 / 案の番号
 * @returns The name of the design system / 土台の名前
 */
export const designSystemFor = (round: number, variant: Variant): string =>
  DESIGN_SYSTEMS[(round - 1 + variant - 1) % DESIGN_SYSTEMS.length];

const isObj = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);
const inRange = (v: unknown, min: number, max: number): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;

// NOTE: An unterminated quote would swallow the next declaration, so quotes must pair up.
const usableFont = (v: unknown): v is string =>
  typeof v === 'string' &&
  v.trim().length > 0 &&
  v.length <= FONT_FAMILY_MAX &&
  /^[\p{L}\p{N} ,'"-]+$/u.test(v) &&
  !/["']/.test(v.replace(/"[^"]*"|'[^']*'/g, ''));

/** A checked style, or the name of the first field that failed. */
export type StyleRead = { ok: true; style: VisualStyle } | { ok: false; reason: string };

/**
 * Check the style fields of one direction.
 *
 * @param raw - Decoded object from the model or a stored row / 復号した値
 * @param variant - Which variant it must match / 案の番号
 * @returns The style, or the field that failed / 型付きの値か失敗した項目
 */
export function readVisualStyle(raw: unknown, variant: Variant): StyleRead {
  const bad = (reason: string): StyleRead => ({ ok: false, reason });
  if (!isObj(raw)) return bad('shape');
  const { colors, buttons, fontFamily, fontSize, spaceUnit, radius } = raw;
  const density = VISUAL_DENSITIES[variant];
  if (!isObj(colors) || !COLOR_KEYS.every((k) => /^#[0-9a-f]{6}$/i.test(String(colors[k] ?? '')))) {
    return bad('colors');
  }
  if (!usableFont(fontFamily)) return bad('fontFamily');
  if (!inRange(fontSize, ...density.fontSize)) return bad('fontSize');
  if (spaceUnit !== density.spaceUnit) return bad('spaceUnit');
  if (!inRange(radius, 0, RADIUS_MAX)) return bad('radius');
  if (
    !isObj(buttons) ||
    !BUTTON_KEYS.every((k) => buttons[k] === 'left' || buttons[k] === 'right') ||
    buttons.dialogConfirm === buttons.dialogCancel
  ) {
    return bad('buttons');
  }
  const fitReason = typeof raw.fitReason === 'string' ? raw.fitReason.trim() : '';
  if (!fitReason || fitReason.length > MOCK_SUMMARY_MAX || /[\r\n]/.test(fitReason)) {
    return bad('fitReason');
  }
  return {
    ok: true,
    style: {
      colors: Object.fromEntries(
        COLOR_KEYS.map((k) => [k, colors[k] as string]),
      ) as VisualStyle['colors'],
      fontFamily: fontFamily.trim(),
      fontSize,
      spaceUnit: density.spaceUnit,
      radius,
      buttons: Object.fromEntries(
        BUTTON_KEYS.map((k) => [k, buttons[k] as Side]),
      ) as VisualStyle['buttons'],
      fitReason,
    },
  };
}
