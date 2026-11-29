/**
 * Home state sync
 *
 * Re-exports the change-signal hook shared by the Home screen pollers.
 */
export { useHomeStateSync, HOME_STATE_FALLBACK_MS, HOME_STATE_STALE_MS } from './useHomeStateSync';
export type { HomeStateTopic } from './useHomeStateSync';
