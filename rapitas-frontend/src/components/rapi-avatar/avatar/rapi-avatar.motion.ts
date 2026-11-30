/**
 * rapi-avatar.motion
 *
 * The keyframes, periods and unit conversions of ラピ's motion. Only
 * `transform` and `opacity` are animated, on HTML layers, so the compositor
 * runs the loops without a style or layout pass per frame. Applying them to
 * elements is `useRapiMotion`'s job.
 */
import { EYES, PLUS, VIEW_BOX_SIZE } from './rapi-avatar.tokens';

/**
 * How long the startle lasts.
 *
 * Short on purpose: it is a reaction, not a performance, and it sits in the
 * corner of every page. Exported so the dock's timer and the animation
 * cannot drift apart.
 */
export const STARTLE_DURATION_MS = 420;

/**
 * The stretch itself.
 *
 * Anchored at her base (see `STRETCH_ORIGIN`) rather than the centre:
 * scaling about the centre grows ラピ downwards too, through the front of her
 * own orbit, while from her base she rises out of it.
 *
 * Only the y axis moves, so this is a stretch and not a resize. Inline in the
 * drawing because it is self-contained — there is no stylesheet for this
 * component to live in.
 */
export const STARTLE_KEYFRAMES = `
@keyframes rapi-startle {
  0%   { transform: scaleY(1); }
  32%  { transform: scaleY(1.14); }
  68%  { transform: scaleY(0.97); }
  100% { transform: scaleY(1); }
}
@keyframes rapi-shadow {
  0%   { transform: scale(1); opacity: 1; }
  32%  { transform: scale(0.88); opacity: 0.72; }
  68%  { transform: scale(1.02); opacity: 1; }
  100% { transform: scale(1); opacity: 1; }
}
@media (prefers-reduced-motion: reduce) {
  @keyframes rapi-startle { from, to { transform: none; } }
  @keyframes rapi-shadow { from, to { transform: none; opacity: 1; } }
}
`;

/** Bottom of the body (y 107 of 120): the point she stretches from. */
export const STRETCH_ORIGIN = '50% 89.1667%';

/** The eyes' centre line (y 72 of 120): the point they blink about. */
export const BLINK_ORIGIN = `50% ${(EYES.y / VIEW_BOX_SIZE) * 100}%`;

export const LOOK_DURATION_MS = 3000;
export const BLINK_DURATION_MS = 4500;
export const PULSE_DURATION_MS = 1400;

/** How far the "+" rises (viewBox units, inside its own rotation) and how fast. */
export const BOB = {
  calm: { rise: -2.2, durationMs: 3000 },
  waiting: { rise: -4, durationMs: 1200 },
} as const;

/** Where the thinking eyes drift to, in viewBox units. */
const LOOK_OFFSET = { x: 2.5, y: -2.5 } as const;

/** How tall an eye is when shut, in viewBox units. */
const SHUT_RY = 0.6;

const round = (value: number) => Number(value.toFixed(4));

/**
 * The bob as seen from outside the "+" group's `rotate(15) scale(0.9)`, since
 * the layer that moves is not inside it.
 *
 * @param rise - Movement along the "+"'s own y axis / 「+」の軸に沿った移動量
 * @returns The same movement in viewBox units / viewBox 座標での移動量
 */
export function bobOffset(rise: number): { x: number; y: number } {
  const angle = (PLUS.rotate * Math.PI) / 180;
  return {
    x: -PLUS.scale * rise * Math.sin(angle),
    y: PLUS.scale * rise * Math.cos(angle),
  };
}

/**
 * Keyframe names for one avatar. The translations are in pixels, so their
 * names carry the size and two sizes on a page do not collide.
 *
 * @param size - Rendered size in px / 表示サイズ
 * @returns The names to put in `animationName` / キーフレーム名
 */
export function motionNames(size: number) {
  const suffix = String(size).replace(/[^0-9a-zA-Z-]/g, '_');
  return {
    look: `rapi-look-${suffix}`,
    bobCalm: `rapi-bob-${suffix}`,
    bobWaiting: `rapi-bob-waiting-${suffix}`,
    blinkCalm: 'rapi-blink',
    blinkWaiting: 'rapi-blink-waiting',
    pulse: 'rapi-pulse',
  };
}

/**
 * The looping keyframes for one avatar size.
 *
 * Pixels rather than percentages: percentage translations are not reliably
 * composited.
 *
 * @param size - Rendered size in px / 表示サイズ
 * @returns The stylesheet text / スタイルシート文字列
 */
export function motionKeyframes(size: number): string {
  const names = motionNames(size);
  const px = (units: number) => `${round((units * size) / VIEW_BOX_SIZE)}px`;
  const move = (x: number, y: number) => `transform: translate(${px(x)}, ${px(y)});`;
  const bob = (name: string, rise: number) => {
    const { x, y } = bobOffset(rise);
    return `@keyframes ${name} {
  0%, 100% { ${move(0, 0)} }
  50% { ${move(x, y)} }
}`;
  };
  // 5.8 and 6.6 are the eye's ry at rest and while waiting.
  const blink = (name: string, ry: number) => `@keyframes ${name} {
  0%, 92%, 100% { transform: scaleY(1); }
  96% { transform: scaleY(${round(SHUT_RY / ry)}); }
}`;

  return `
${bob(names.bobCalm, BOB.calm.rise)}
${bob(names.bobWaiting, BOB.waiting.rise)}
@keyframes ${names.look} {
  0%, 100% { ${move(0, 0)} }
  33.3333%, 66.6667% { ${move(LOOK_OFFSET.x, LOOK_OFFSET.y)} }
}
${blink(names.blinkCalm, 5.8)}
${blink(names.blinkWaiting, 6.6)}
@keyframes ${names.pulse} {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.45; }
}
[data-app-hidden='true'] [data-rapi-motion] {
  animation-play-state: running !important;
}
`;
}

/**
 * The negative delay that puts a loop on the base SVG's clock, where SMIL ran
 * it: a state change or a poke then continues the cycle instead of restarting
 * it.
 *
 * @param clockMs - Time on the avatar's base SVG / 土台の svg の時計の現在値
 * @param durationMs - The loop's period / 周期
 * @returns A CSS `animation-delay` value / animation-delay の値
 */
export function syncDelay(clockMs: number, durationMs: number): string {
  return `-${clockMs % durationMs}ms`;
}
