/**
 * ExecutingTasksFilter
 *
 * Re-exports the display-freshness predicate for the routes layer. The
 * implementation lives under services because the Home change fingerprint uses
 * it too, and services must not import routes.
 */
export {
  EXECUTING_DISPLAY_STALE_MS,
  TERMINAL_SESSION_STATUSES,
  selectExecutingRows,
  type ExecutingRowLike,
} from '../../../services/communication/home-state/executing-tasks-filter';
