'use client';
/**
 * RapiAvatarComets
 *
 * One pass of the comets: a fixed window over a pre-drawn strip of frames that
 * `transform` steps through, so the compositor runs the lap without a style or
 * paint pass per frame. SMIL on `stroke-dashoffset` could not do that.
 */
import { useMemo } from 'react';
import { cometCycle, cometName } from '../rapi-avatar.motion';
import { useRapiMotion } from '../useRapiMotion';
import { cometFrontClip, cometStripUrl, cometWindow } from './comet-strip';

interface Props {
  size: number;
  /** Comets on the ring, 1 to 4. / 彗星の数 */
  count: number;
  /** False holds the first frame. / 動かすか */
  animate: boolean;
  /** Set on the front pass only: keeps the near half. / 手前側の切り抜き */
  front?: boolean;
}

/**
 * @param props - Size, comet count, motion and which pass it is
 */
export function RapiAvatarComets({ size, count, animate, front }: Props) {
  const { left, top, width, height } = cometWindow(size);
  const cycle = cometCycle(count);
  const frames = animate ? cycle.frames : 1;
  // Rebuilt only when the picture changes: a new URL makes the browser decode
  // the image again, which can blank it for a frame.
  const image = useMemo(() => cometStripUrl(size, count, frames), [size, count, frames]);
  const { ref, style } = useRapiMotion(
    animate ? cometName(size, count) : undefined,
    cycle.durationMs,
  );
  const stripWidth = frames * width;

  return (
    <div
      style={{
        gridArea: '1 / 1',
        justifySelf: 'start',
        alignSelf: 'start',
        marginLeft: left,
        marginTop: top,
        width,
        height,
        overflow: 'hidden',
        // Paints in document order with the other layers once they composite.
        isolation: 'isolate',
        clipPath: front ? cometFrontClip(size) : undefined,
      }}
    >
      <div
        ref={ref}
        data-rapi-motion="comet"
        style={{
          width: stripWidth,
          height,
          backgroundImage: image,
          backgroundSize: `${stripWidth}px ${height}px`,
          backgroundRepeat: 'no-repeat',
          ...style,
          // Overrides the hook's linear: each frame is a still picture.
          ...(animate && { animationTimingFunction: `steps(${frames})` }),
        }}
      />
    </div>
  );
}
