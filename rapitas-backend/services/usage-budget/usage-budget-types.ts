/**
 * usage-budget-types
 *
 * Shared types for the theme usage aggregation and its classification rules.
 * Types and constants only — no logic.
 */

/** themeId used for executions that resolve to no theme (未分類). */
export const UNCLASSIFIED_THEME_ID = 0;

/** Accepted range for the client timezone offset (UTC-14:00 … UTC+14:00). */
export const TZ_OFFSET_MIN = -840;
export const TZ_OFFSET_MAX = 840;

/** One execution reduced to the fields the usage aggregation needs. */
export interface ExecutionUsageSample {
  /** startedAt ?? createdAt */
  at: Date;
  tokens: number;
  durationMs: number;
  costUsd: number;
  themeId: number;
}

/** Aggregation-only re-classification rule. */
export interface ClassificationRule {
  id?: number;
  themeId: number;
  keyword: string;
  sortOrder: number;
  enabled: boolean;
}
