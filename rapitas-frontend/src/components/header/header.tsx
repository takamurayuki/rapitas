'use client';
/**
 * header/header.tsx
 *
 * Main Header orchestrator component.
 * Composes the sticky top bar, slide-out side navigation panel,
 * and restart dialogs. All state logic lives in useHeader().
 */

import { Menu, X, Lightbulb } from 'lucide-react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { useHeader } from './useHeader';
import { useHeaderNavItems } from './useHeaderNavItems';
import { SideNav } from './side-nav';
import { HeaderSearch } from './header-search';
import { HeaderToolbar } from './header-toolbar';
import { RestartDialogs } from './restart-dialogs';
import { HistoryNavButtons } from './history';

/**
 * Sticky application header with a hamburger-triggered side navigation panel.
 */
export default function Header() {
  const h = useHeader();
  const t = useTranslations('nav');
  const navItems = useHeaderNavItems(h.getShortcutLabel, Lightbulb);

  if (h.hideHeader || (h.isTaskDetailPage && !h.showHeader)) {
    return null;
  }

  return (
    <>
      {/* z-110: above the task slide panel (z-50) and side nav (z-100) so header
          menus are never hidden behind them, but below modal dialogs (z-200). */}
      <header className="app-main-header sticky top-0 z-110 border-b border-zinc-200 dark:border-zinc-800 bg-white dark:bg-indigo-dark-900">
        <div className="flex items-center h-16 px-1.5 sm:px-6">
          <div className="flex shrink-0 items-center gap-1 sm:gap-2 md:gap-3">
            <button
              onClick={() => h.setIsMenuOpen(!h.isMenuOpen)}
              className="p-1.5 sm:p-2 rounded-lg text-zinc-600 dark:text-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors"
              aria-label={t('openMenu')}
            >
              {h.isMenuOpen ? <X className="w-6 h-6" /> : <Menu className="w-6 h-6" />}
            </button>

            {/* Back/forward live here for every screen; pages no longer carry
                their own back buttons. */}
            <HistoryNavButtons />

            {/* NOTE: The desktop app (Tauri) shows no brand block — desktop apps
                rarely title their own header, and home stays reachable via the
                side nav's タスク一覧 (href="/"). Two layers, so there is neither
                a hydration mismatch nor a flash: `tauri:hidden` hides it from
                the first paint (layout.tsx's head script tags <html> with
                `tauri` before React loads), and once mounted isTauriEnv drops
                it from the DOM. Server/static HTML always includes it.
                The Web wordmark shows at every width (nav57); a 390px phone
                keeps room for the search by compacting the toolbar below md
                (header-toolbar.tsx) and this row's padding instead. */}
            {!h.isTauriEnv && (
              <Link
                href="/"
                className="flex items-center gap-2 group tauri:hidden"
                data-testid="header-brand"
              >
                <div className="flex items-center gap-2">
                  <span className="text-lg font-bold text-indigo-600 dark:text-indigo-400">
                    Rapi+
                  </span>
                </div>
              </Link>
            )}
          </div>

          <HeaderSearch
            searchQuery={h.searchQuery}
            setSearchQuery={h.setSearchQuery}
            handleSearchKeyDown={h.handleSearchKeyDown}
            debounceTimerRef={h.debounceTimerRef}
          />

          <HeaderToolbar
            isMoreMenuOpen={h.isMoreMenuOpen}
            setIsMoreMenuOpen={h.setIsMoreMenuOpen}
            moreMenuRef={h.moreMenuRef}
            isDarkMode={h.isDarkMode}
            darkModeMounted={h.darkModeMounted}
            toggleTheme={h.toggleTheme}
            isTauriEnv={h.isTauriEnv}
            isRestarting={h.isRestarting}
            handleRestartClick={h.handleRestartClick}
          />
        </div>
      </header>

      <SideNav
        menuRef={h.menuRef}
        isMenuOpen={h.isMenuOpen}
        isMenuPinned={h.isMenuPinned}
        setIsMenuPinned={h.setIsMenuPinned}
        setIsMenuOpen={h.setIsMenuOpen}
        filteredNavItems={navItems}
        expandedItems={h.expandedItems}
        toggleExpand={h.toggleExpand}
        // NOTE: The user is withheld until mount, like isAuthLoading: the server
        // renders signed-out, and a user resolved before this tree hydrates made
        // the account button's label and name differ (hydration error after sign-in).
        user={h.hasMounted ? h.user : null}
        isAuthLoading={!h.hasMounted || h.isAuthLoading}
        handleLogout={h.handleLogout}
      />

      <RestartDialogs
        restartConfirmDialog={h.restartConfirmDialog}
        setRestartConfirmDialog={h.setRestartConfirmDialog}
        executeRestart={h.executeRestart}
        isRestarting={h.isRestarting}
      />

      <style jsx global>{`
        .line-animate-vertical {
          transform-origin: top;
          transform: scaleY(0);
          animation: draw-vertical var(--line-duration, 0.22s) ease-out forwards;
          animation-delay: var(--line-delay, 0s);
          will-change: transform;
        }

        .line-animate-horizontal {
          transform-origin: left;
          transform: scaleX(0);
          animation: draw-horizontal var(--line-duration, 0.22s) ease-out forwards;
          animation-delay: calc(var(--line-delay, 0s) + var(--line-stagger, 0.12s));
          will-change: transform;
        }

        @keyframes draw-vertical {
          from {
            transform: scaleY(0);
          }
          to {
            transform: scaleY(1);
          }
        }

        @keyframes draw-horizontal {
          from {
            transform: scaleX(0);
          }
          to {
            transform: scaleX(1);
          }
        }
      `}</style>
    </>
  );
}
