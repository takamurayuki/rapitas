/**
 * comet-strip
 *
 * Pure geometry of ラピ's comets: the window they live in, the one wide SVG
 * image holding every frame of a lap, and the near-half clip. Rendering and
 * timing are `RapiAvatarComets`' job.
 */
import { RAPI_AVATAR_TOKENS, RING, VIEW_BOX_SIZE } from '../rapi-avatar.tokens';

/**
 * Frames in one lap (30 per second). Divisible by 1..4, so every comet count
 * gets a whole number of frames.
 */
export const COMET_FRAMES_PER_LAP = 180;

/** The tilted ellipse plus half the widest stroke and a margin, in viewBox units. */
const BOUNDS = { left: 4, top: 42, right: 116, bottom: 98 } as const;

const round = (value: number) => Number(value.toFixed(4));

/** The window in CSS px. Even numbers stay whole device px at DPR 1.5 too. */
export function cometWindow(size: number) {
  const k = size / VIEW_BOX_SIZE;
  const down = (units: number) => Math.floor((units * k) / 2) * 2;
  const up = (units: number) => Math.ceil((units * k) / 2) * 2;
  const left = down(BOUNDS.left);
  const top = down(BOUNDS.top);
  return { left, top, width: up(BOUNDS.right) - left, height: up(BOUNDS.bottom) - top };
}

/** Tail tip, tail, root and head; the head is a dot made by the round linecap. */
function cometLayers(period: number) {
  return [
    { len: Math.min(34, period * 0.7), width: 1.4, opacity: 0.18 },
    { len: Math.min(20, period * 0.42), width: 2.4, opacity: 0.32 },
    { len: Math.min(10, period * 0.2), width: 3.6, opacity: 0.6 },
    { len: 0.01, width: 6.4, opacity: 1 },
  ];
}

/**
 * The strip: `frames` windows side by side, each holding the comets advanced by
 * one more step along the same ellipse SMIL animated.
 *
 * @param size - Rendered avatar size in px / 表示サイズ
 * @param count - Comets on the ring / 彗星の数
 * @param frames - Frames to draw, from the start of the lap / 描くコマ数
 * @returns A CSS `url()` of the SVG / SVG の `url()`
 */
export function cometStripUrl(size: number, count: number, frames: number): string {
  const { left, top, width, height } = cometWindow(size);
  const k = size / VIEW_BOX_SIZE;
  const viewBox = [left, top, width, height].map((px) => round(px / k)).join(' ');
  const period = 100 / count;
  const layers = cometLayers(period);
  const shape = `cx="${RING.cx}" cy="${RING.cy}" rx="${RING.rx}" ry="${RING.ry}" pathLength="100"`;

  const frame = (index: number) => {
    const travelled = (100 * index) / COMET_FRAMES_PER_LAP;
    const ellipses = layers
      .map(
        (l) =>
          `<ellipse ${shape} stroke-width="${l.width}" opacity="${l.opacity}" ` +
          `stroke-dasharray="${l.len} ${period - l.len}" ` +
          `stroke-dashoffset="${round(l.len - travelled)}"/>`,
      )
      .join('');
    return (
      `<svg x="${index * width}" width="${width}" height="${height}" viewBox="${viewBox}">` +
      `<g transform="rotate(${RING.tilt} ${RING.cx} ${RING.cy})">${ellipses}</g></svg>`
    );
  };

  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${frames * width}" height="${height}">` +
    `<g fill="none" stroke="${RAPI_AVATAR_TOKENS.comet}" stroke-linecap="round">` +
    `${Array.from({ length: frames }, (_, i) => frame(i)).join('')}</g></svg>`;

  // encodeURIComponent leaves ( ) ' alone, which would end the url() early.
  const encoded = encodeURIComponent(svg).replace(
    /[()']/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `url("data:image/svg+xml,${encoded}")`;
}

/**
 * The near half of the orbit (y >= cy in the ring's tilted frame) in the
 * window's own pixels — the area the ring's SVG `clipPath` keeps.
 *
 * @param size - Rendered avatar size in px / 表示サイズ
 * @returns A CSS `clip-path` value / clip-path の値
 */
export function cometFrontClip(size: number): string {
  const { left, top } = cometWindow(size);
  const k = size / VIEW_BOX_SIZE;
  const angle = (RING.tilt * Math.PI) / 180;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const corners = [
    [-90, 0],
    [90, 0],
    [90, 60],
    [-90, 60],
  ];
  const points = corners.map(([x, y]) => {
    const px = (RING.cx + x * cos - y * sin) * k - left;
    const py = (RING.cy + x * sin + y * cos) * k - top;
    return `${round(px)}px ${round(py)}px`;
  });
  return `polygon(${points.join(', ')})`;
}
