'use client';
/**
 * RapiAvatarHost
 *
 * Mounts ラピ (Rapi) once, in the app shell, so it is there on every
 * page and survives navigation.
 *
 * It joins what the avatar draws to what rapitas is doing and to the theme.
 * The panel opens whenever ラピ is clicked and holds her conversation.
 * Not responsible for the state of auto-run tasks or for resuming interrupted
 * executions: those are followed on the task list's workflow cards.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { usePathname } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useDarkMode } from '@/hooks/useDarkMode';
import { RapiAvatarDock } from './avatar/RapiAvatarDock';
import { RapiAvatarPanel } from './panel/RapiAvatarPanel';
import { placePanel, useRapiDrag } from './avatar/drag';
import { useRapiAvatarState } from './state/useRapiAvatarState';
import { isAppShellHidden } from '@/utils/app-shell';
import { RapiFloatBridge } from './float/RapiFloatBridge';
import { useRapiEnvironment } from './float/rapi-environment';
import { isTauriDesktop } from './float/rapi-float-protocol';
import { RapiSplitPane } from './split/RapiSplitPane';
import { useRapiSplitMode } from './split/useRapiSplitMode';

/** A rectangle measured just before switching views, for the walk over. */
type FlyRect = Pick<DOMRect, 'left' | 'top' | 'width' | 'height'>;

/** Where she is drawn right now, in whichever view. */
function measure(selector: string): FlyRect | null {
  const el = document.querySelector(selector);
  if (!el) return null;
  const { left, top, width, height } = el.getBoundingClientRect();
  return { left, top, width, height };
}

/**
 * How wide the panel is on a window with room for it.
 *
 * 448, up from 320: at 320 the box was too cramped to write a request in
 * (reported 2026-11-14). Narrowed to the window by `placePanel`. Where it
 * sits — above her by default, 12px clear so the tail touches her head — is
 * worked out there too, from wherever she has been carried.
 */
const PANEL_WIDTH_PX = 448;

/**
 * The resident avatar, bottom-right. Mounted only where she belongs.
 *
 * Exported for her own window on the desktop (`/rapi-float`), which mounts
 * this same component so she looks as she does here.
 */
export function RapiAvatarResident() {
  const t = useTranslations('rapiAvatar');
  const { isDarkMode: ownDark } = useDarkMode();
  // In her own window the theme is the main window's, handed in (#1535).
  const env = useRapiEnvironment();
  const isDarkMode = env ? env.dark : ownDark;
  const [open, setOpen] = useState(false);

  /**
   * Whether she has ever been opened.
   *
   * The panel stays mounted once it has been, so closing it keeps what was
   * typed, which tab was chosen, and — the expensive part — any request
   * still in flight. A roadmap draft takes tens of seconds; unmounting on
   * close threw the answer away with no way back but asking again.
   *
   * Mounted lazily rather than always, because it opens on the survey and
   * that costs a request: mounting it up front would spend one on every page
   * load, before she has been asked for anything.
   */
  const [everOpened, setEverOpened] = useState(false);
  const toggle = useCallback(() => {
    setEverOpened(true);
    setOpen((prev) => !prev);
  }, []);

  // NOTE: No longer reads the resumable executions (2026-12-09). They only fed
  // the cards removed from her chat and a wait she showed for interrupted runs
  // that auto-run resumes by itself; the hook polled for nothing drawn.
  const { state, agents } = useRapiAvatarState();
  const drag = useRapiDrag();
  const placement = useMemo(
    () => placePanel(drag.position, drag.viewport, PANEL_WIDTH_PX),
    [drag.position, drag.viewport],
  );

  const close = useCallback(() => setOpen(false), []);

  // The split view, laid out after the mobile app's ラピ screen. Measured
  // before switching so she walks over from wherever she was drawn.
  const [split, setSplit] = useRapiSplitMode();
  const [flyFrom, setFlyFrom] = useState<FlyRect | null>(null);
  const toggleSplit = useCallback(() => {
    setFlyFrom(measure(split ? '[data-rapi-split-avatar="true"]' : '[data-rapi-avatar="true"]'));
    setEverOpened(true);
    setOpen(true);
    setSplit(!split);
  }, [split, setSplit]);
  // Opened straight into the pane after a reload, the panel must exist.
  useEffect(() => {
    if (split) setEverOpened(true);
  }, [split]);

  // Silent while idle — the bubble is for saying something, and the spec
  // keeps movement and speech for when something is actually happening.
  // NOTE: Also silent while agents run or think (2026-11-21). The home page's
  // auto-run strip names the task and its phase, so the bubble that listed
  // the running tasks (2026-11-20) only repeated it. She still speaks when
  // something needs the user: approval, an error, done.
  const quiet = state === 'idle' || state === 'running' || state === 'thinking';
  const message = quiet ? undefined : t(`message.${state}`, { count: agents });

  return (
    <>
      {split && (
        <RapiSplitPane
          state={state}
          agents={agents}
          dark={isDarkMode}
          message={message}
          flyFrom={flyFrom}
        />
      )}
      {/* Kept at this position in both views, so switching never remounts it. */}
      {everOpened && (
        <RapiAvatarPanel
          split={split}
          onToggleSplit={toggleSplit}
          open={open || split}
          onClose={close}
          placement={placement}
          dark={isDarkMode}
        />
      )}
      {!split && (
        <RapiAvatarDock
          flyFrom={flyFrom}
          state={state}
          agents={agents}
          theme={isDarkMode ? 'dark' : 'light'}
          // The bubble steps aside while the panel is up; two things
          // speaking at once in one corner is what this change removed.
          message={open ? undefined : message}
          onClick={toggle}
          drag={drag}
        />
      )}
    </>
  );
}

/**
 * Keeps ラピ out of the pages that are not the app.
 *
 * A separate component rather than an early return inside the one above,
 * because the gate has to sit AHEAD of the hooks: they subscribe and read
 * `/health`, and nothing she offers — filing a task, the survey — is
 * reachable before signing in. Returning early inside that component would
 * also change its hook count when the route changes.
 */
export default function RapiAvatarHost() {
  const pathname = usePathname();
  // Decided after mount: the server render has no Tauri, and choosing on the
  // first render would make the two disagree. Nothing until then, rather
  // than a guess: guessing "browser" would mount her here on the desktop
  // for one render.
  const [where, setWhere] = useState<'pending' | 'desktop' | 'browser'>('pending');
  useEffect(() => setWhere(isTauriDesktop() ? 'desktop' : 'browser'), []);

  if (where === 'pending') return null;
  // On the desktop she is drawn in a window of her own laid over this one,
  // because the in-app browser's pages are OS surfaces no element here can
  // be drawn above (#1535). The bridge also decides when she is shown, so it
  // stays mounted on the pages she is kept off.
  if (where === 'desktop') return <RapiFloatBridge />;
  if (isAppShellHidden(pathname)) {
    return null;
  }
  return <RapiAvatarResident />;
}
