/**
 * HomeStateWatcher
 *
 * Re-reads the Home fingerprint every 5 s while an SSE client is connected and
 * broadcasts `home_state` on change, or every 15 s so clients can tell the
 * watcher is alive. One server-side check replaces each screen's own polling,
 * and also catches writes from the agent worker process and time-based changes
 * that no write path could announce.
 */
import { createLogger } from '../../../config/logger';
import { realtimeService } from '../realtime-service';
import { readHomeStateFingerprint, type HomeStateFingerprint } from './home-state-fingerprint';

const log = createLogger('home-state-watcher');

const CHECK_INTERVAL_MS = 5_000;
const RESEND_AFTER_MS = 15_000;

/** What the watcher needs; injectable for tests. */
export interface HomeStateWatcherDeps {
  clientCount: () => number;
  fingerprint: () => Promise<HomeStateFingerprint>;
  broadcast: (data: HomeStateFingerprint) => void;
  now?: () => number;
}

/**
 * Build a watcher whose `tick` performs one check.
 *
 * @param deps - Client count, fingerprint reader and sender / 接続数・指紋・送信
 * @returns The watcher / 監視器
 */
export function createHomeStateWatcher(deps: HomeStateWatcherDeps): { tick: () => Promise<void> } {
  const now = deps.now ?? Date.now;
  let sent = '';
  let sentAt = 0;
  let running = false;
  let failing = false;

  const tick = async (): Promise<void> => {
    // A slow read must finish first, or an older value could be sent last.
    if (running) return;
    if (deps.clientCount() === 0) {
      sent = '';
      return;
    }
    running = true;
    try {
      const data = await deps.fingerprint();
      const key = `${data.tasks}:${data.executions}`;
      if (key !== sent || now() - sentAt >= RESEND_AFTER_MS) {
        deps.broadcast(data);
        sent = key;
        sentAt = now();
      }
      failing = false;
    } catch (err) {
      // Sending nothing makes the clients fall back to their own polling.
      // Warned once per failure streak: this runs every 5 s.
      if (!failing) log.warn({ err }, '[HomeState] Could not read the state — no signal sent');
      failing = true;
    } finally {
      running = false;
    }
  };
  return { tick };
}

async function readFromRuntime(): Promise<HomeStateFingerprint> {
  // Dynamic: keeps the database and orchestrator out of this module's importers.
  const [{ prisma }, { getCurrentActiveExecutionIds }, { isRestartWaitActive }] = await Promise.all(
    [
      import('../../../config/database'),
      import('../../agents/resumable-execution/current-active-task-ids'),
      import('../../scheduling/auto-restart-merged-code/restart-wait'),
    ],
  );
  return readHomeStateFingerprint({
    db: prisma as never,
    getActiveExecutionIds: getCurrentActiveExecutionIds,
    isRestartWait: () => isRestartWaitActive(),
    now: () => new Date(),
  });
}

const runtimeDeps: HomeStateWatcherDeps = {
  clientCount: () => realtimeService.getClientCount(),
  fingerprint: readFromRuntime,
  broadcast: (data) => realtimeService.broadcast('home_state', 'home_state', data),
};

let timer: ReturnType<typeof setInterval> | null = null;

/**
 * Start the periodic check. Calling it again does nothing.
 *
 * @param deps - Override for tests / テスト用の差し替え
 */
export function startHomeStateWatcher(deps: HomeStateWatcherDeps = runtimeDeps): void {
  if (timer) return;
  const watcher = createHomeStateWatcher(deps);
  timer = setInterval(() => void watcher.tick(), CHECK_INTERVAL_MS);
  timer.unref?.();
}

/** Stop the periodic check. */
export function stopHomeStateWatcher(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
