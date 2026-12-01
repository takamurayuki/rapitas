/**
 * window-visibility
 *
 * Turns what the desktop says about a window's visibility into this window's
 * hidden flag. Not responsible for subscribing or storing — see
 * useAppVisibility.
 */

/** Sent by the desktop on change. Mirrors `VISIBILITY_EVENT` in `window_visibility.rs`. */
export const VISIBILITY_EVENT = 'app://visibility';

/** Command answering the calling window's current state. */
export const VISIBILITY_COMMAND = 'get_window_visibility';

/**
 * Reads the hidden flag out of a visibility payload (`{ label, hidden }`).
 *
 * A global `listen` also receives events addressed to other windows, so the
 * label is checked here rather than trusted to the delivery.
 *
 * @param payload - Event payload or command answer / イベントまたはコマンドの応答
 * @param label - This window's label / このウィンドウのラベル
 * @returns The hidden flag, or null when the payload is malformed or another
 *   window's / 非表示フラグ（不正または別ウィンドウ宛てなら null）
 */
export function toHidden(payload: unknown, label: string): boolean | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const candidate = payload as { label?: unknown; hidden?: unknown };
  if (candidate.label !== label || typeof candidate.hidden !== 'boolean') return null;
  return candidate.hidden;
}
