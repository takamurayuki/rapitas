/**
 * page-view-tracker
 *
 * Decides which path changes count as opening a screen and sends them to the
 * backend. Not responsible for observing the router (PageViewRecorder does).
 */
import { UI_SOURCE_HEADER, UI_SOURCE_VALUE } from '@/lib/api-headers';
import { API_BASE_URL } from '@/utils/api';

/**
 * Tauri popup windows. Kept here because MainWindowOnly's list does not cover
 * /today-todo.
 */
const POPUP_PATHS = [
  '/rapi-float',
  '/pomodoro-float',
  '/quick-capture',
  '/notification-toast',
  '/today-todo',
];

/** The path without query, fragment or trailing slash. */
function stripPath(pathname: string): string {
  let path = pathname.split(/[?#]/, 1)[0];
  while (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1);
  return path;
}

/**
 * Turn a location path into the screen name to record.
 *
 * @param pathname - Path, optionally with query or fragment / 道筋
 * @returns Screen path with numeric segments as `[id]`, or null for popup windows / 記録する道筋（小窓は null）
 */
export function toPageViewPath(pathname: string): string | null {
  const path = stripPath(pathname);
  if (POPUP_PATHS.some((p) => path === p || path.startsWith(`${p}/`))) return null;
  return path
    .split('/')
    .map((segment) => (/^\d+$/.test(segment) ? '[id]' : segment))
    .join('/');
}

/**
 * Create a tracker that sends once per screen change.
 *
 * @param send - Called with each screen path to record / 記録する道筋の送り先
 * @returns Function to call with every observed path / 道筋を受け取る関数
 */
export function createPageViewTracker(send: (path: string) => void): (pathname: string) => void {
  let last: string | null = null;
  return (pathname) => {
    // Compared before grouping, so /tasks/1 to /tasks/2 counts as two visits
    // while a query-only change or a StrictMode re-run does not.
    const current = stripPath(pathname);
    if (current === last) return;
    last = current;
    const path = toPageViewPath(current);
    if (path !== null) send(path);
  };
}

/**
 * Send one page view. Failures are dropped so the screen is never affected.
 *
 * @param path - Screen path to record / 記録する道筋
 */
export function sendPageView(path: string): void {
  // NOTE: plain fetch, not fetchWithRetry: a retry could count one visit twice.
  fetch(`${API_BASE_URL}/behavior/page-view`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', [UI_SOURCE_HEADER]: UI_SOURCE_VALUE },
    body: JSON.stringify({ path }),
  }).catch(() => {});
}
