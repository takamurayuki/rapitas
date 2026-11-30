/**
 * process-snapshot
 *
 * Public API of the shared, asynchronous process-table feed used by the
 * descendant tracker and the resource sampler.
 */
export {
  SNAPSHOT_FEED_INTERVAL_MS,
  subscribeProcessSnapshots,
  flushSnapshotFeed,
  configureSnapshotFeed,
  resetSnapshotFeed,
  type SnapshotListener,
  type SnapshotSchedule,
} from './snapshot-feed';
export {
  readResourceSnapshot,
  parseResourceTable,
  WINDOWS_BIRTH_EXPR,
  type ResourceSnapshotEntry,
} from './snapshot-reader';
