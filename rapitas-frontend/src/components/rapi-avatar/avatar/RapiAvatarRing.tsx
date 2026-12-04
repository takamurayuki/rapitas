/**
 * RapiAvatarRing
 *
 * One pass of the tilted orbit's track. It is drawn twice per avatar: whole
 * behind the body, and clipped to its front half over it. Also holds the
 * stacked-layer surface the other layers share. The comets on the orbit are
 * `comet/`'s job.
 */
import type { CSSProperties, ReactNode } from 'react';
import { RING } from './rapi-avatar.tokens';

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
  /** Set on the front pass only: the clip that keeps its near half. / 手前側の切り抜き */
  clipId?: string;
}

/**
 * @param props - The track's colour and which pass it is
 */
export function RapiAvatarRing({ color, trackOpacity, clipId }: Props) {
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
        <ellipse
          cx={RING.cx}
          cy={RING.cy}
          rx={RING.rx}
          ry={RING.ry}
          fill="none"
          stroke={color}
          strokeWidth={1}
          opacity={trackOpacity}
        />
      </g>
    </g>
  );
}
