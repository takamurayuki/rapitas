'use client';
/**
 * RapiAvatarFace
 *
 * The body and eyes: the one-off startle stretch around them, and inside it a
 * layer for the thinking drift and a layer for the blink.
 */
import type { ReactNode } from 'react';
import { BODY, EYES, RAPI_AVATAR_TOKENS, type RapiAvatarState } from './rapi-avatar.tokens';
import {
  BLINK_DURATION_MS,
  BLINK_ORIGIN,
  LOOK_DURATION_MS,
  STARTLE_DURATION_MS,
  STRETCH_ORIGIN,
  motionNames,
} from './rapi-avatar.motion';
import { useRapiMotion } from './useRapiMotion';
import { RapiAvatarSvg, layerStyle } from './RapiAvatarRing';

interface Props {
  state: RapiAvatarState;
  size: number;
  color: string;
  animate: boolean;
  /** Mid-startle, already false when motion is reduced. / 驚いている最中か */
  startle: boolean;
  startleKey: number;
}

// A component of its own so it is inside the keyed stretch: a poke replaces
// the element, and the hook has to time the new one.
function MotionLayer({
  motion,
  name,
  durationMs,
  size,
  origin,
  children,
}: {
  motion: 'look' | 'blink';
  name: string | undefined;
  durationMs: number;
  size: number;
  origin?: string;
  children: ReactNode;
}) {
  const { ref, style } = useRapiMotion(name, durationMs);
  return (
    <div
      ref={ref}
      data-rapi-motion={motion}
      style={{ ...layerStyle(size), transformOrigin: origin, ...style }}
    >
      {children}
    </div>
  );
}

function Eyes({ state, startle }: { state: RapiAvatarState; startle: boolean }) {
  if (state === 'done') {
    return (
      <g
        fill="none"
        stroke={RAPI_AVATAR_TOKENS.eye}
        strokeWidth={4}
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M42.5 74 Q48 66.5 53.5 74" />
        <path d="M66.5 74 Q72 66.5 77.5 74" />
      </g>
    );
  }
  if (state === 'error') {
    return (
      <g fill="none" stroke={RAPI_AVATAR_TOKENS.eye} strokeWidth={4} strokeLinecap="round">
        <path d="M42.5 72 L53.5 72" />
        <path d="M66.5 72 L77.5 72" />
      </g>
    );
  }
  // The eyes stretch with the body rather than simply growing: taller, barely
  // wider. Scaling both ways reads as "bigger"; taller reads as startled, and
  // it matches what the body is doing in the same frame.
  const rx = startle ? 4.6 : state === 'waiting' ? 5 : 4.3;
  const ry = startle ? 8.4 : state === 'waiting' ? 6.6 : 5.8;
  return (
    <>
      {[EYES.left, EYES.right].map((x) => (
        <ellipse key={x} cx={x} cy={EYES.y} rx={rx} ry={ry} fill={RAPI_AVATAR_TOKENS.eye} />
      ))}
    </>
  );
}

/**
 * The stretch wraps the body and eyes and not the ring: the orbit carries the
 * comets, which report on real work and should not move because someone
 * clicked. ラピ stretches inside her own orbit.
 *
 * CSS, not SMIL. A SMIL animation with no `begin` starts at document time
 * zero, so one inserted into a page that has been open for a few minutes is
 * already over before it exists. A CSS animation starts when the element does,
 * and the key means every poke inserts a new element.
 *
 * @param props - What the face shows and whether it moves
 */
export function RapiAvatarFace({ state, size, color, animate, startle, startleKey }: Props) {
  const names = motionNames(size);
  const dots = state !== 'done' && state !== 'error';
  // Blinks wherever the eyes are dots, not only at rest: a face that stops
  // blinking the moment it gets busy reads as frozen. It does stop while
  // startled — blinking through a jolt reads as unbothered.
  const blink =
    animate && dots && !startle
      ? state === 'waiting'
        ? names.blinkWaiting
        : names.blinkCalm
      : undefined;

  return (
    <div
      key={`startle-${startleKey}`}
      data-startle={startle ? 'true' : undefined}
      style={{
        ...layerStyle(size),
        // Paints in document order with the other layers once they composite.
        isolation: 'isolate',
        ...(startle && {
          transformOrigin: STRETCH_ORIGIN,
          animation: `rapi-startle ${STARTLE_DURATION_MS}ms cubic-bezier(0.33, 1, 0.68, 1) 1`,
        }),
      }}
    >
      <RapiAvatarSvg size={size}>
        <circle cx={BODY.cx} cy={BODY.cy} r={BODY.r} fill={color} />
      </RapiAvatarSvg>
      <MotionLayer
        motion="look"
        name={animate && state === 'thinking' ? names.look : undefined}
        durationMs={LOOK_DURATION_MS}
        size={size}
      >
        <MotionLayer
          motion="blink"
          name={blink}
          durationMs={BLINK_DURATION_MS}
          size={size}
          origin={BLINK_ORIGIN}
        >
          <RapiAvatarSvg size={size}>
            <Eyes state={state} startle={startle} />
          </RapiAvatarSvg>
        </MotionLayer>
      </MotionLayer>
    </div>
  );
}
