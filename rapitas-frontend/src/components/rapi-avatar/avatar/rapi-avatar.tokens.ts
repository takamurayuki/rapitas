/**
 * rapi-avatar.tokens
 *
 * The colours and geometry of ラピ, from the design's reference and
 * `rapi-avatar-spec.md`. Holds no motion — see `rapi-avatar.motion`.
 */

export type RapiAvatarState =
  | 'idle' // 待機
  | 'thinking' // 思考中
  | 'running' // 実行中
  | 'waiting' // 承認待ち
  | 'done' // 完了
  | 'error'; // エラー

/* ───────── デザイントークン ───────── */

export const RAPI_AVATAR_TOKENS = {
  body: { light: '#6366F1', dark: '#818CF8' }, // indigo-500 / indigo-400
  trackOpacity: { light: 0.22, dark: 0.32 },
  /**
   * How dark her cast shadow is.
   *
   * Higher in dark mode and still barely visible there: the page behind her
   * is near-black, so there is almost nothing left to darken. A glow would
   * read on that background, but a glowing floor is not a shadow, and the
   * design language rules glows out (tell #3).
   */
  shadowOpacity: { light: 0.17, dark: 0.36 },
  comet: '#F59E0B', // amber-500
  eye: '#FFFFFF',
  plus: {
    thinking: '#94A3B8', // slate-400
    running: '#F59E0B', // amber-500（彗星と同色）
    waiting: '#8B5CF6', // violet-500
    done: '#10B981', // emerald-500
    error: '#EF4444', // red-500
  },
  cometLapDuration: '6s',
} as const;

/* ───────── ジオメトリ（viewBox 0 0 120 120） ───────── */

export const VIEW_BOX_SIZE = 120;
export const RING = { cx: 60, cy: 70, rx: 54, ry: 17, tilt: -18 } as const;
export const BODY = { cx: 60, cy: 70, r: 37 } as const;
export const EYES = { left: 48, right: 72, y: 72 } as const;
export const PLUS = { x: 84, y: 22, rotate: 15, rotateError: 60, scale: 0.9 } as const;

/**
 * The shadow she casts, on the page behind her.
 *
 * Below her underside (the body is a circle at cy 70 with r 37, so 107) with
 * a gap: a shadow touching the object reads as the object resting on the
 * floor, and the gap is what says it is hovering. Narrower than she is and
 * very flat, for the same reason — a shadow as wide as its object reads as
 * the object itself.
 *
 * The first version left 4.5 units of gap, which measured 3px at the docked
 * size and read as almost touching. It is 14.5 now — a fifth of her
 * diameter. Moving it away alone would be wrong: something further above its
 * shadow casts a smaller, fainter one, so the ellipse shrank and the opacity
 * came down with the distance.
 *
 * It extends past the 120-unit viewBox, which is why the svg is
 * `overflow: visible`.
 */
export const SHADOW = { cx: 60, cy: 127, rx: 23, ry: 5.5 } as const;
