'use client';
/**
 * RapiAvatar
 *
 * ラピ (Rapi), the character who lives in the app's corner: a face, a tilted
 * ring, and a "+" badge. Drawn as stacked SVG layers that this file assembles;
 * every loop runs as CSS on a layer.
 *
 * The character is ラピ; the product is Rapi+. The badge is the difference
 * between the two, which is why it sits on the character's head rather than
 * anywhere else. The name itself is a catalogue string — see `useAvatarName`.
 *
 * Ported from the design's reference implementation. Every coordinate,
 * colour, duration and amplitude here is from that reference and from
 * `rapi-avatar-spec.md`, and is deliberately left alone — only the strings
 * were moved to next-intl, to match the rest of the app.
 *
 * Styles stay inline rather than becoming Tailwind classes: the values are
 * the design (a `12px 12px 4px 12px` radius, a specific shadow), and
 * keeping them written out is what makes them checkable against the spec.
 *
 * Not responsible for deciding WHICH state to show — see
 * `useRapiAvatarState`.
 */
import { useId, type CSSProperties } from 'react';
import { useTranslations } from 'next-intl';
import { RAPI_AVATAR_TOKENS, SHADOW, type RapiAvatarState } from './rapi-avatar.tokens';
import { STARTLE_DURATION_MS, STARTLE_KEYFRAMES, motionKeyframes } from './rapi-avatar.motion';
import { usePrefersReducedMotion } from './useRapiMotion';
import { RapiAvatarRing, RapiAvatarSvg } from './RapiAvatarRing';
import { RapiAvatarFace } from './RapiAvatarFace';
import { RapiAvatarBadge } from './RapiAvatarBadge';
import { RapiAvatarComets } from './comet';

export { RAPI_AVATAR_TOKENS, STARTLE_DURATION_MS, type RapiAvatarState };

export interface RapiAvatarProps {
  state: RapiAvatarState;
  /** running 時に環を回る彗星の数（1〜4）。rapitas の並列度に合わせる。既定 1 */
  agents?: number;
  /** 表示サイズ(px)。既定 88 */
  size?: number;
  theme?: 'light' | 'dark';
  /** idle 時の「+」の色。既定はインディゴ（本体と同色） */
  accent?: 'indigo' | 'amber';
  /** 環（軌道線）を表示するか。既定 true */
  showTrack?: boolean;
  /** 省略時は OS の prefers-reduced-motion に従う */
  reducedMotion?: boolean;
  /**
   * Whether ラピ is mid-startle: stretched tall, eyes tall with her, no blink.
   *
   * Held by the caller rather than timed here, so the drawing stays a pure
   * function of its props. / 驚いている最中か
   */
  startled?: boolean;
  /**
   * Bumped by the caller on every poke.
   *
   * An animation already on an element does not replay, so this
   * keys the layer and a second poke replaces the element instead of being
   * swallowed. / 小突かれるたびに増える値
   */
  startleKey?: number;
  className?: string;
  style?: CSSProperties;
}

/**
 * The spoken name of each state, from `rapiAvatar.<state>`.
 *
 * A hook rather than a constant map so the labels follow the UI locale the
 * way the rest of the app does.
 *
 * @returns A lookup from state to its label / 状態からラベルを引く関数
 */
export function useStateLabel(): (state: RapiAvatarState) => string {
  const t = useTranslations('rapiAvatar');
  return (state) => t(state);
}

/**
 * The character's name — ラピ in Japanese, Rapi in English.
 *
 * It is not the product name. The app is called Rapi+; the character that
 * lives in its corner is ラピ, and the "+" on its head is what turns the one
 * into the other. The avatar used to announce itself as "Rapi+ 実行中", which
 * read as though the application were the thing running.
 *
 * @returns The localised character name / ローカライズされたキャラクター名
 */
export function useAvatarName(): string {
  return useTranslations('rapiAvatar')('name');
}

/* ───────── 本体 ───────── */

export function RapiAvatar({
  state,
  agents = 1,
  size = 88,
  theme = 'light',
  accent = 'indigo',
  showTrack = true,
  reducedMotion,
  startled = false,
  startleKey = 0,
  className,
  style,
}: RapiAvatarProps) {
  const label = useStateLabel();
  const name = useAvatarName();
  const prefersReduced = usePrefersReducedMotion();
  const animate = !(reducedMotion ?? prefersReduced);
  const uid = useId().replace(/:/g, '');
  const clipId = `rapi-front-${uid}`;
  const shadowId = `rapi-shadow-${uid}`;

  const body = RAPI_AVATAR_TOKENS.body[theme];
  const shadowOpacity = RAPI_AVATAR_TOKENS.shadowOpacity[theme];
  const plusColor =
    state === 'idle'
      ? accent === 'amber'
        ? RAPI_AVATAR_TOKENS.comet
        : body
      : RAPI_AVATAR_TOKENS.plus[state];
  const startle = startled && animate;
  const ring = {
    color: body,
    trackOpacity: showTrack ? RAPI_AVATAR_TOKENS.trackOpacity[theme] : 0,
  };
  // 彗星: running のときだけ。agents 個を等間隔に配置
  const cometCount = state === 'running' ? Math.max(1, Math.min(4, Math.round(agents))) : 0;
  const comets = cometCount > 0 ? { size, count: cometCount, animate } : null;

  // Back to front: shadow and far track, far comets, body and eyes, near track,
  // near comets, "+".
  return (
    <div className={className} style={{ display: 'grid', width: size, height: size, ...style }}>
      <svg
        width={size}
        height={size}
        viewBox="0 0 120 120"
        role="img"
        aria-label={`${name} ${label(state)}`}
        style={{ gridArea: '1 / 1', overflow: 'visible' }}
      >
        <style>{STARTLE_KEYFRAMES}</style>
        <style>{motionKeyframes(size)}</style>

        <defs>
          {/*
            Soft edges from a gradient rather than a blur filter: a filter on an
            element that sits over every page in the app is a per-frame cost for
            something that never changes shape, and the falloff is the only part
            that matters.
          */}
          <radialGradient id={shadowId}>
            <stop offset="0%" stopColor="#000000" stopOpacity={shadowOpacity} />
            <stop offset="55%" stopColor="#000000" stopOpacity={shadowOpacity * 0.55} />
            <stop offset="100%" stopColor="#000000" stopOpacity={0} />
          </radialGradient>
        </defs>

        {/*
          影。First, so everything is painted over it, and outside the startle
          layer so it stays on the ground while she rises out of it. When she
          does, it draws back a little — motion that tracks a real state change.
        */}
        <ellipse
          data-shadow="true"
          cx={SHADOW.cx}
          cy={SHADOW.cy}
          rx={SHADOW.rx}
          ry={SHADOW.ry}
          fill={`url(#${shadowId})`}
          style={
            startle
              ? {
                  transformBox: 'fill-box',
                  transformOrigin: 'center',
                  animation: `rapi-shadow ${STARTLE_DURATION_MS}ms cubic-bezier(0.33, 1, 0.68, 1) 1`,
                }
              : undefined
          }
        />

        <RapiAvatarRing {...ring} />
      </svg>

      {comets && <RapiAvatarComets {...comets} />}

      <RapiAvatarFace
        state={state}
        size={size}
        color={body}
        animate={animate}
        startle={startle}
        startleKey={startleKey}
      />

      <RapiAvatarSvg size={size} style={{ isolation: 'isolate' }}>
        <RapiAvatarRing {...ring} clipId={clipId} />
      </RapiAvatarSvg>

      {comets && <RapiAvatarComets {...comets} front />}

      <RapiAvatarBadge state={state} size={size} color={plusColor} animate={animate} />
    </div>
  );
}
