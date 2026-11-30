/**
 * RapiAvatarRing
 *
 * One pass of the tilted orbit and its comets. It is drawn twice per avatar:
 * whole behind the body, and clipped to its front half over it. Also holds the
 * stacked-layer surface the other layers share.
 */
import type { CSSProperties, ReactNode } from 'react';
import { RAPI_AVATAR_TOKENS, RING } from './rapi-avatar.tokens';

/**
 * One layer of the drawing: every layer fills the same grid cell. Not
 * `position`ed, which would paint the shadow (it overflows the box) over the
 * text that follows the avatar.
 *
 * @param size - Rendered size in px / 表示サイズ
 * @returns The layer's box / 層の style
 */
export function layerStyle(size: number): CSSProperties {
  return { gridArea: '1 / 1', display: 'grid', width: size, height: size };
}

/**
 * A decorative SVG layer; only the avatar's base layer is announced.
 *
 * @param props - Rendered size, its contents and extra style
 */
export function RapiAvatarSvg({
  size,
  children,
  style,
}: {
  size: number;
  children: ReactNode;
  style?: CSSProperties;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 120 120"
      aria-hidden="true"
      style={{ gridArea: '1 / 1', overflow: 'visible', ...style }}
    >
      {children}
    </svg>
  );
}

interface Props {
  /** The body colour the track takes. / 軌道線の色 */
  color: string;
  trackOpacity: number;
  /** 0 outside `running`. / 彗星の数 */
  cometCount: number;
  animate: boolean;
  /** Set on the front pass only: the clip that keeps its near half. / 手前側の切り抜き */
  clipId?: string;
}

/**
 * The comets keep SMIL: they travel the ellipse at a constant arc length per
 * second, and rotating or scaling a layer would change the shape of the orbit
 * or the width of the stroke.
 *
 * @param props - The ring's colour, comets and which pass it is
 */
export function RapiAvatarRing({ color, trackOpacity, cometCount, animate, clipId }: Props) {
  const period = 100 / Math.max(cometCount, 1);
  const cometLayers = [
    { len: Math.min(34, period * 0.7), width: 1.4, opacity: 0.18 }, // 尾の先
    { len: Math.min(20, period * 0.42), width: 2.4, opacity: 0.32 },
    { len: Math.min(10, period * 0.2), width: 3.6, opacity: 0.6 },
    { len: 0.01, width: 6.4, opacity: 1 }, // 頭（丸い linecap で点になる）
  ];
  const ellipse = { cx: RING.cx, cy: RING.cy, rx: RING.rx, ry: RING.ry };

  return (
    <g transform={`rotate(${RING.tilt} ${RING.cx} ${RING.cy})`}>
      {clipId && (
        <defs>
          {/* 回転後の座標系で y>=70 が「環の手前側」 */}
          <clipPath id={clipId} clipPathUnits="userSpaceOnUse">
            <rect x={-30} y={RING.cy} width={180} height={60} />
          </clipPath>
        </defs>
      )}
      <g clipPath={clipId ? `url(#${clipId})` : undefined}>
        <ellipse {...ellipse} fill="none" stroke={color} strokeWidth={1} opacity={trackOpacity} />
        {cometCount > 0 && (
          <g fill="none" stroke={RAPI_AVATAR_TOKENS.comet} strokeLinecap="round">
            {cometLayers.map((l, i) => (
              <ellipse
                key={i}
                {...ellipse}
                pathLength={100}
                strokeWidth={l.width}
                opacity={l.opacity}
                strokeDasharray={`${l.len} ${period - l.len}`}
                strokeDashoffset={l.len}
              >
                {animate && (
                  <animate
                    attributeName="stroke-dashoffset"
                    values={`${l.len};${l.len - 100}`}
                    dur={RAPI_AVATAR_TOKENS.cometLapDuration}
                    repeatCount="indefinite"
                  />
                )}
              </ellipse>
            ))}
          </g>
        )}
      </g>
    </g>
  );
}
