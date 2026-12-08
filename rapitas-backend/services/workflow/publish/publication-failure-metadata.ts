/**
 * publication-failure-metadata
 *
 * The failure facts every writer of a "no PR" transition row stores, so the
 * rows can be read and compared alike. Not responsible for writing the row.
 */
import { conflictRecordMetadata, type ConflictRecord } from '../conflict-resolution/classify';
import type { AutoCommitPRResult } from './workflow-auto-commit-types';

/** Failure facts of one publication attempt; absent facts are dropped by JSON. */
export interface PublicationFailureMetadata {
  prError?: string;
  error?: string;
  /** Already masked where the push failed. */
  pushOutput?: string;
  conflictRecord?: ConflictRecord;
}

/**
 * @param acpr - performAutoCommitAndPR result / 公開処理の結果
 * @returns Metadata fragment for the row / 行に載せる項目
 */
export function publicationFailureMetadata(
  acpr: Pick<AutoCommitPRResult, 'autoPRResult' | 'error' | 'baseSyncResult'>,
): PublicationFailureMetadata {
  return {
    prError: acpr.autoPRResult?.error,
    error: acpr.error,
    pushOutput: acpr.autoPRResult?.pushOutput,
    ...conflictRecordMetadata(acpr.baseSyncResult),
  };
}
