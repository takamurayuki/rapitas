/**
 * code-change-record
 *
 * Public API of the per-execution code-change record.
 */
export { readCodeChange } from './code-change-record';
export type { CodeChange, CodeChangeRecord } from './code-change-record';
export { beginCodeChangeSegment, closeCodeChangeSegment } from './code-change-segment';
export type { CodeChangeSegment } from './code-change-segment';
