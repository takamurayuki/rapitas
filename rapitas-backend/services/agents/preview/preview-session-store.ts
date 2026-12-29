/**
 * preview-session-store
 *
 * In-process state of the live previews (established sessions, in-flight
 * launches, who asked for each) plus stopping and status reads. Starting a
 * preview lives in preview-session-manager; deciding which previews the end of
 * an agent phase may stop lives in preview-ownership.
 */
import { createLogger } from '../../../config/logger';
import type { LaunchedApp } from '../verification/runtime-smoke/app-launcher';
import type { PlaywrightWorker } from '../verification/runtime-smoke/playwright-worker-client';

const log = createLogger('preview-session');

/**
 * Who asked for a preview. An agent's preview carries the phase generation it
 * was started in, so a late end of an older phase cannot stop a newer one.
 */
export type PreviewOwner = { startedBy: 'agent'; generation: number } | { startedBy: 'human' };

export interface PreviewSession {
  app: Pick<LaunchedApp, 'logs' | 'stop'>;
  worker: PlaywrightWorker;
  url: string;
  startedAt: Date;
  lastAccessedAt: Date;
  /** Absent is treated as a human's preview. / 未設定は人の起動扱い */
  owner?: PreviewOwner;
}

// Exported for preview-interaction.ts (interact/inspect need the same live
// session map, via preview-session-manager) — startPreview/stopPreview own its
// lifecycle; interact/inspect only ever read an existing entry or touch
// lastAccessedAt, never create/delete one.
export const sessions = new Map<number, PreviewSession>();

/**
 * Resources for an in-progress (not yet fully established) startPreview
 * call, keyed by taskId. The dev-server process and headless browser are
 * genuinely slow to spin up (launch, health-poll, navigate — tens of
 * seconds), and the HTTP handler keeps running to completion even after the
 * calling client gives up waiting (a timed-out fetch on the frontend does
 * NOT cancel the in-flight request on the server). Without tracking these
 * as soon as they're created, a client that gives up (navigates away, hits
 * its own timeout) leaves the dev server + browser running forever — never
 * reachable via `sessions` because the attempt never got that far. Every
 * stopPreview/new startPreview call for the task kills whatever's here, so
 * retries self-heal instead of piling up orphaned processes (confirmed live:
 * three abandoned `next dev` instances all fighting over the same `.next`
 * build cache, which is almost certainly why every one of them then hung).
 */
export type PendingPreview = {
  app?: Pick<LaunchedApp, 'logs' | 'stop'>;
  worker?: PlaywrightWorker;
  controller?: AbortController;
  owner?: PreviewOwner;
};
export const pending = new Map<number, PendingPreview>();
export const requestVersions = new Map<number, number>();
/** Accepted start requests still waiting for the previous preview to stop. */
export const requested = new Map<number, PreviewOwner>();

/** Stop and forget an in-progress launch for a task, if one is tracked. */
export async function killPending(taskId: number): Promise<void> {
  const p = pending.get(taskId);
  if (!p) return;
  pending.delete(taskId);
  p.controller?.abort();
  if (p.worker) await p.worker.close().catch(() => {});
  if (p.app) p.app.stop();
}

/**
 * @param taskId - Task to check. / 対象タスクID
 * @returns Who asked for the running or starting preview. / 起動者（なければ undefined）
 */
export function getTrackedOwner(taskId: number): PreviewOwner | undefined {
  return sessions.get(taskId)?.owner ?? pending.get(taskId)?.owner ?? requested.get(taskId);
}

/**
 * Stop a task's preview session (dev server + headless browser), AND cancel
 * an in-progress start attempt for the same task if one is still launching
 * (see `pending`) — e.g. the user clicks Stop while the UI is showing
 * "starting...". No-op if neither is present.
 *
 * @param taskId - Task whose preview to stop. / 対象タスクID
 */
export async function stopPreview(taskId: number): Promise<void> {
  requestVersions.set(taskId, (requestVersions.get(taskId) ?? 0) + 1);
  requested.delete(taskId);
  // Both the launch and the session are detached before the first await: a start
  // arriving while the old browser closes must not be torn down by this stop.
  const killing = killPending(taskId);
  const s = sessions.get(taskId);
  sessions.delete(taskId);
  await Promise.all([killing, s && closeSession(taskId, s)]);
}

async function closeSession(taskId: number, s: PreviewSession): Promise<void> {
  await s.worker.close().catch(() => {});
  s.app.stop();
  log.info({ taskId }, '[preview] session stopped');
}

/**
 * Stop every active/in-progress preview session. Called from the backend's
 * graceful shutdown path so a `playwright-worker.mjs` process (and the
 * browser it launched) never outlives the backend process that started it —
 * previously nothing closed these on shutdown, so restarting the server
 * while a preview was open/starting left the worker + browser running as
 * orphans, accumulating across repeated restarts.
 */
export async function stopAllPreviewSessions(): Promise<void> {
  const taskIds = new Set<number>([...sessions.keys(), ...pending.keys()]);
  if (taskIds.size === 0) return;
  log.info({ count: taskIds.size }, '[preview] stopping all sessions for shutdown');
  await Promise.all([...taskIds].map((taskId) => stopPreview(taskId)));
}

export interface PreviewStatus {
  active: boolean;
  url?: string;
  startedAt?: string;
  /**
   * A start attempt is in flight (dev server booting / health-check polling
   * / browser launching) but not yet in `sessions`. Distinguishes "nothing
   * running, show Start" from "already starting elsewhere, don't offer
   * Start again" — e.g. the page was reloaded moments after clicking Start,
   * before the original (now-gone) request had a chance to resolve.
   */
  pending?: boolean;
}

/**
 * @param taskId - Task to check. / 対象タスクID
 * @returns Whether a preview is running (or starting), and since when. / 起動状態
 */
export function getPreviewStatus(taskId: number): PreviewStatus {
  const s = sessions.get(taskId);
  if (s) return { active: true, url: s.url, startedAt: s.startedAt.toISOString() };
  if (pending.has(taskId)) return { active: false, pending: true };
  return { active: false };
}

/**
 * Count of fully-established preview sessions right now — each one holds a
 * live playwright-worker.mjs process + browser + dev server. Surfaced in the
 * system status panel so this normally-invisible resource usage (the whole
 * reason this session spent effort on stray-process cleanup) is visible to
 * the user instead of only discoverable via manual process inspection.
 *
 * @returns Number of active sessions (does not include in-progress `pending` launches). / 起動中セッション数
 */
export function getActivePreviewCount(): number {
  return sessions.size;
}
