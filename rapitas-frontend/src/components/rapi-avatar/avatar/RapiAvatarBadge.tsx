'use client';
/**
 * RapiAvatarBadge
 *
 * The "+" on her head. It bobs, and pulses while waiting; it never turns. Its
 * tilt is a static SVG transform, so the moving layers are outside it.
 */
import { PLUS, type RapiAvatarState } from './rapi-avatar.tokens';
import { BOB, PULSE_DURATION_MS, motionNames } from './rapi-avatar.motion';
import { useRapiMotion } from './useRapiMotion';
import { RapiAvatarSvg, layerStyle } from './RapiAvatarRing';

interface Props {
  state: RapiAvatarState;
  size: number;
  color: string;
  animate: boolean;
}

/**
 * @param props - The state, size and colour of the "+"
 */
export function RapiAvatarBadge({ state, size, color, animate }: Props) {
  const names = motionNames(size);
  const waiting = state === 'waiting';
  const bob = useRapiMotion(
    animate && state !== 'error' ? (waiting ? names.bobWaiting : names.bobCalm) : undefined,
    waiting ? BOB.waiting.durationMs : BOB.calm.durationMs,
  );
  const pulse = useRapiMotion(animate && waiting ? names.pulse : undefined, PULSE_DURATION_MS);

  return (
    <div
      ref={bob.ref}
      data-rapi-motion="bob"
      style={{ ...layerStyle(size), isolation: 'isolate', ...bob.style }}
    >
      <div ref={pulse.ref} data-rapi-motion="pulse" style={{ ...layerStyle(size), ...pulse.style }}>
        <RapiAvatarSvg size={size}>
          <g
            transform={`translate(${PLUS.x} ${PLUS.y}) rotate(${state === 'error' ? PLUS.rotateError : PLUS.rotate}) scale(${PLUS.scale})`}
          >
            <rect x={-10} y={-3.6} width={20} height={7.2} rx={3.6} fill={color} />
            <rect x={-3.6} y={-10} width={7.2} height={20} rx={3.6} fill={color} />
          </g>
        </RapiAvatarSvg>
      </div>
    </div>
  );
}
