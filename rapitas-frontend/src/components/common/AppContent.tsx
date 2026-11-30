'use client';
/**
 * AppContent
 *
 * Wraps page content and shifts it right when the side nav is pinned, so the
 * fixed nav panel no longer overlaps the content. Only offsets on large screens
 * (≥lg); on small screens the pinned nav stays an overlay. No effect when
 * unpinned, so default layout is unchanged.
 *
 * Also reserves space for the integrated terminal (Ctrl+J) and the task
 * detail slide panel when either is docked in split mode (left or right), so
 * those fixed-position panels are genuinely side-by-side with the page rather
 * than covering it. Both widths sum when they share an edge. Uses padding (not
 * margin) so it composes with the nav's margin-based offset above without
 * either one fighting the other for the same CSS property.
 */
import { usePathname } from 'next/navigation';
import { useNavStore } from '@/stores/nav-store';
import { useTerminalStore } from '@/feature/terminal/terminal-store';
import {
  useTaskDetailVisibilityStore,
  TASK_DETAIL_SPLIT_WIDTH_VW,
} from '@/stores/task-detail-visibility-store';
import { useLinkViewStore } from '@/stores/link-view-store';
import { linkPaneSide, linkPaneWidthVw } from '@/components/link-view/LinkViewHost';
import { useTaskPanelWidthVw } from '@/components/link-view/useTaskPanelWidth';
import { isBrowserRoute } from '@/components/link-view/browser-screen/browser-screen-slot';
import { isAppShellHidden } from '@/utils/app-shell';
import { useNavigationHistorySync } from '@/components/header/history/navigation-history-sync';

/**
 * @param children - Page content to render / 描画するページコンテンツ
 */
export default function AppContent({ children }: { children: React.ReactNode }) {
  // NOTE: Hosted here, not in the header — AppContent is rendered on every
  // route, so history is recorded even where the header is not (/auth etc.),
  // and the header's back/forward state is right the moment it reappears.
  useNavigationHistorySync();
  // The pin flag outlives the nav: it is remembered across navigation, while
  // the nav itself is not rendered on /auth or in the popup windows. Reserving
  // its width there left the sign-in form with an empty 18rem column on its
  // left (2026-10-29), so the offset follows whether the nav is RENDERED.
  const pathname = usePathname();
  const hasSideNav = !isAppShellHidden(pathname);
  const isMenuPinned = useNavStore((state) => state.isMenuPinned) && hasSideNav;
  const terminalIsOpen = useTerminalStore((s) => s.isOpen);
  const terminalDisplayMode = useTerminalStore((s) => s.displayMode);
  const terminalDockSide = useTerminalStore((s) => s.dockSide);
  const terminalSplitWidthPercent = useTerminalStore((s) => s.splitWidthPercent);
  const terminalHasTabs = useTerminalStore((s) => s.tabs.length > 0);
  const isTerminalSplitOpen = terminalDisplayMode === 'split' && terminalIsOpen && terminalHasTabs;

  const isTaskDetailVisible = useTaskDetailVisibilityStore((s) => s.isTaskDetailVisible);
  const taskDetailDisplayMode = useTaskDetailVisibilityStore((s) => s.displayMode);
  const taskDetailDockSide = useTaskDetailVisibilityStore((s) => s.dockSide);
  const isTaskSplitOpen = isTaskDetailVisible && taskDetailDisplayMode === 'split';

  // The link pane takes the edge the task detail panel is not on, so the
  // reservation has to follow it rather than assume the right (#1065).
  //
  // Keyed on `isOpen`, which is what decides whether the pane is drawn —
  // not on there being a tab. Hiding the pane deliberately KEEPS the tabs
  // so Ctrl+B can bring them back, so `activeId !== null` stayed true and
  // the page kept the padding, leaving the content squeezed against the
  // far edge with nothing beside it. The same mistake the other way round:
  // Ctrl+B on an empty pane opens the saved-pages library, which has no
  // tab and still occupies the width.
  // NOTE: Not on /browser — the pane is not drawn there (the full screen
  // shows the same tabs), so reserving its width would only squeeze the
  // screen (nav60 §3.1).
  const isLinkViewOpen = useLinkViewStore((s) => s.isOpen) && !isBrowserRoute(pathname);
  const linkSide = linkPaneSide(isTaskDetailVisible, taskDetailDockSide);
  // Must match the pane's own width, or the gap it was widened to fill
  // simply reappears as page padding on the other side — so it comes from
  // the same measurement, not a parallel calculation.
  const linkWidthVw = linkPaneWidthVw(useTaskPanelWidthVw(isTaskDetailVisible));

  const reservedVw = (side: 'left' | 'right'): number =>
    (isTerminalSplitOpen && terminalDockSide === side ? terminalSplitWidthPercent : 0) +
    (isTaskSplitOpen && taskDetailDockSide === side ? TASK_DETAIL_SPLIT_WIDTH_VW : 0) +
    (isLinkViewOpen && side === linkSide ? linkWidthVw : 0);
  const rightVw = reservedVw('right');
  const leftVw = reservedVw('left');

  return (
    <div
      className="app-page-content transition-[padding] duration-200 ease-out"
      style={{
        // NOTE: ラピ's split pane is NOT added here: its width is a CSS variable
        // (set by event from her window on the desktop) and is reserved by the
        // `.app-page-content > div` rule in globals.css, so this stays empty
        // when nothing here is reserved.
        paddingRight: rightVw ? `${rightVw}vw` : undefined,
        paddingLeft: leftVw ? `${leftVw}vw` : undefined,
      }}
    >
      {/* ml-72 matches the nav width (w-72). Animate to match the panel transition. */}
      <div className={`transition-[margin] duration-300 ${isMenuPinned ? 'lg:ml-72' : ''}`}>
        {children}
      </div>
    </div>
  );
}
