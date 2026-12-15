/**
 * preference-scheduler
 *
 * Runs the preference scan a few minutes after start and every few hours, so a
 * conversation is never delayed by it. Not responsible for what a pass does.
 */
import { createLogger } from '../../../config/logger';
import { runPreferencePass, type PassResult } from './preference-candidates';
import { databaseSources } from './preference-source-db';
import { createLocalModel } from './preference-local-model';

const log = createLogger('preference-scheduler');

const FIRST_DELAY_MS = 10 * 60_000; // after boot, when SQLite is busiest
const INTERVAL_MS = 6 * 60 * 60_000;

let inFlight: Promise<PassResult | null> | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;

/**
 * Run one pass now; concurrent calls share the running one.
 *
 * @param run - The pass; replaceable in tests / 実行する処理
 * @returns The pass result, or null when it failed / 結果（失敗時 null）
 */
export function runPreferencePassOnce(
  run: () => Promise<PassResult> = () =>
    runPreferencePass({ model: createLocalModel(), sources: databaseSources }),
): Promise<PassResult | null> {
  if (inFlight) return inFlight;
  inFlight = run()
    .catch((err: unknown) => {
      // The next scheduled pass retries; nothing was marked.
      log.warn({ err }, 'preference pass failed');
      return null;
    })
    .finally(() => {
      inFlight = null;
    });
  return inFlight;
}

/**
 * Start the schedule; a second call does nothing.
 *
 * @param firstDelay - Wait before the first pass / 最初の実行までの待ち
 * @param interval - Wait between passes / 周期
 * @param run - The pass / 実行する処理
 */
export function startPreferenceCandidateScheduler(
  firstDelay = FIRST_DELAY_MS,
  interval = INTERVAL_MS,
  run?: () => Promise<PassResult>,
): void {
  if (timer) return;
  const tick = async () => {
    await runPreferencePassOnce(run);
    timer = setTimeout(tick, interval);
    timer.unref?.();
  };
  timer = setTimeout(tick, firstDelay);
  timer.unref?.();
}

/** Stop the schedule (tests and shutdown). */
export function stopPreferenceCandidateScheduler(): void {
  if (timer) clearTimeout(timer);
  timer = null;
}
