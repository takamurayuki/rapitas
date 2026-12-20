/**
 * viewpoint-shadow-types
 *
 * Shared shapes of the viewpoint shadow: the fixed seats and their viewpoints,
 * the row a seat returns and the record stored per seat. Not responsible for
 * running seats or storing records.
 */

/** Timeline event type of every viewpoint shadow record. */
export const VIEWPOINT_SHADOW_EVENT = 'viewpoint_shadow';

/** Actor id of the reservation rows that count toward the daily cap. */
export const VIEWPOINT_RESERVATION_ACTOR = 'viewpoint-shadow:reservation';

/** Runs per local day; one run = all three seats. The single place the cap lives. */
export const VIEWPOINT_DAILY_CAP = 30;

/** Characters kept of a seat's `summary` in a record. */
export const SUMMARY_MAX_CHARS = 500;
/** Characters kept of a seat's `evidence` in a record. */
export const EVIDENCE_MAX_CHARS = 1000;

// NOTE: Not the `as const` + `(typeof X)[number]` form — that is what the type-guard generator
// picks up, and its generated file would be a new file under this protected path.
export type ViewpointSeat = 'logic' | 'tests' | 'failure';
export const VIEWPOINT_SEATS: readonly ViewpointSeat[] = ['logic', 'tests', 'failure'];

/** What each seat looks at (vocabulary of review finding kinds). */
export const SEAT_VIEWPOINTS: Readonly<Record<ViewpointSeat, { kinds: string[]; focus: string }>> =
  {
    logic: {
      kinds: ['logic_error', 'input_coverage', 'contract_mismatch'],
      focus: 'ロジックの誤り、入力の網羅、契約（型・呼び出し側との約束）の不一致',
    },
    tests: {
      kinds: ['missing_test'],
      focus: 'そのテストは、守っている行を外すと失敗するか。確かめていない完了条件は無いか',
    },
    failure: {
      kinds: ['error_handling', 'data_integrity', 'concurrency', 'security'],
      focus: '失敗時の扱い、データの整合、同時実行、安全性',
    },
  };

export type RowVerdict = 'ok' | 'issue';
export type RowSeverity = 'blocker' | 'major' | 'minor';

/** One row a seat returns: one acceptance criterion or constraint. */
export interface ViewpointRow {
  target: string;
  verdict: RowVerdict;
  severity: RowSeverity | null;
  summary: string;
  evidence: string;
}

export type ViewpointOutcome = 'complete' | 'incomplete' | 'failed' | 'skipped';

/** The finding shape of the production review, copied as it was. */
export type ProductionFinding = Record<string, unknown>;

/** One stored record (one per seat; `skipped` is one record with seat `all`). */
export interface ViewpointShadowRecord {
  taskId: number;
  /** Id of the production review record; null when it cannot be read without touching production. */
  juryRunId: number | null;
  reviewedAt: string;
  /** May be empty: match by taskId and reviewedAt then. */
  diffFingerprint: string;
  seat: ViewpointSeat | 'all';
  model: string | null;
  durationMs: number | null;
  outcome: ViewpointOutcome;
  reason: string | null;
  rows: ViewpointRow[];
  productionFindings: ProductionFinding[];
}
