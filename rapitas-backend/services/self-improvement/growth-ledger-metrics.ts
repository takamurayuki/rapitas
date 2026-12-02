/**
 * Growth Ledger Metrics
 *
 * Weekly self-growth ledger for the /agents/growth dashboard: computes the
 * five "is the system getting smarter" series (autonomous completion rate,
 * critic first-pass rate, repair efficiency, defect recurrence rate, KB
 * validated ratio) from the append-only WorkflowTransition log and
 * KnowledgeEntry rows. Read-only aggregation over existing columns — not
 * responsible for recording anything new (bounce counting per cause lives in
 * loop-metrics.ts; this module complements it with per-task ratios).
 * The implementation lives in growth-ledger/; this path keeps existing imports.
 */
export {
  computeGrowthLedger,
  computeGrowthLedgerMetrics,
  decodeConcernStatus,
  extractLocation,
  groupTaskEvents,
  normalizeConcernKey,
} from './growth-ledger';
export type {
  ConcernLite,
  ConcernStatusLite,
  GrowthLedger,
  GrowthLedgerInput,
  GrowthLedgerWindow,
  GrowthTransitionRow,
  KbLite,
  TaskEventLite,
} from './growth-ledger';
