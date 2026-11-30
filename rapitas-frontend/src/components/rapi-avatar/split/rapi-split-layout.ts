/**
 * rapi-split-layout
 *
 * The sizes of ラピ's split view, laid out after the mobile app's ラピ screen
 * (her face and name at the top, the conversation below), and the one CSS
 * variable that makes the page leave room for it.
 *
 * Not responsible for drawing the pane — that is `RapiSplitPane`.
 */

/** How wide the pane is. Close to the floating panel's 448px, a little narrower to leave the page room. */
export const RAPI_SPLIT_WIDTH_PX = 420;

/** How tall her header is: the avatar, her name and her status line. */
export const RAPI_SPLIT_HEADER_PX = 128;

/**
 * Her window → the main window, on the desktop: how much width to leave free
 * on the right (0 when the split is off). Her window cannot pad the page,
 * because the page is drawn in the main window under hers.
 */
export const SPLIT_WIDTH_EVENT = 'rapi-float://split-width';

/** The variable `AppContent` adds to its right padding. */
const SPLIT_WIDTH_VAR = '--rapi-split-width';

/**
 * Reserve (or release) the pane's width on this document's page.
 *
 * @param px - Width to leave free on the right, 0 to release it / 右に空ける幅（px、0で解除）
 */
export function applySplitWidth(px: number): void {
  if (typeof document === 'undefined') return;
  const width = Number.isFinite(px) && px > 0 ? Math.round(px) : 0;
  document.documentElement.style.setProperty(SPLIT_WIDTH_VAR, `${width}px`);
}
