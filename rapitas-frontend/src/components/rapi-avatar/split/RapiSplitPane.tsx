'use client';
/**
 * RapiSplitPane
 *
 * ラピ's split view, laid out after the mobile app's ラピ screen: one column
 * on the right of the page, her face and name once at the top, and below it
 * the same conversation the floating panel shows.
 *
 * Draws the column and her header only. The conversation itself is the
 * floating panel's own element, placed into the space under the header by
 * `RapiPanelFrame` — kept where it is in the tree, so switching views does
 * not remount it and lose what was typed or a request still in flight.
 */
import { useRef } from 'react';
import { RAPI_AVATAR_Z } from '@/lib/pane-layering';
import {
  RapiAvatar,
  useAvatarName,
  useStateLabel,
  type RapiAvatarState,
} from '../avatar/RapiAvatar';
import { AVATAR_BOX_PX } from '../avatar/drag';
import { RAPI_SPLIT_HEADER_PX, RAPI_SPLIT_WIDTH_PX } from './rapi-split-layout';
import { useFlyFrom } from './useFlyFrom';
import { splitTop, useChromeBottomPx } from './useChromeBottom';
import { useCutoutClip, useRapiCutouts } from './rapi-cutouts';

interface RapiSplitPaneProps {
  state: RapiAvatarState;
  agents: number;
  dark: boolean;
  /** What she would say in her floating bubble; shown under her name. / 状態の一言 */
  message?: string;
  /**
   * Where she was drawn just before the switch, so she walks over from there
   * and hops on arrival. Null: she is simply there. / 切り替え直前の位置
   */
  flyFrom: Pick<DOMRect, 'left' | 'top' | 'width' | 'height'> | null;
}

/**
 * @param props - Her state and where she walked over from
 */
export function RapiSplitPane({ state, agents, dark, message, flyFrom }: RapiSplitPaneProps) {
  const name = useAvatarName();
  const label = useStateLabel();
  const face = useRef<HTMLDivElement>(null);
  useFlyFrom(face, flyFrom, true);
  // Under the header, like the task detail's split — measured, not assumed.
  const top = splitTop(useChromeBottomPx());
  // An open menu of the app under her pane shows through it (rapi-cutouts.ts).
  const self = useRef<HTMLElement>(null);
  useCutoutClip(self, useRapiCutouts());

  return (
    <aside
      ref={self}
      data-rapi-pane="true"
      aria-label={name}
      className="flex flex-col bg-white dark:bg-zinc-900"
      style={{
        position: 'fixed',
        top,
        right: 0,
        bottom: 0,
        width: RAPI_SPLIT_WIDTH_PX,
        zIndex: RAPI_AVATAR_Z,
        pointerEvents: 'auto',
      }}
    >
      <header
        className="flex shrink-0 flex-col items-center justify-center gap-0.5 border-b border-zinc-200 px-4 dark:border-zinc-700"
        style={{ height: RAPI_SPLIT_HEADER_PX }}
      >
        {/* Marked separately from the floating avatar: switching back measures
            this one to start the walk home from here. */}
        <div ref={face} data-rapi-split-avatar="true">
          <RapiAvatar
            state={state}
            agents={agents}
            size={AVATAR_BOX_PX}
            theme={dark ? 'dark' : 'light'}
          />
        </div>
        <span className="text-sm font-semibold text-zinc-800 dark:text-zinc-100">{name}</span>
        <span className="line-clamp-1 max-w-full text-[11px] text-zinc-400" aria-live="polite">
          {message ?? label(state)}
        </span>
      </header>
    </aside>
  );
}
