/**
 * concern-backlog-service
 *
 * The "懸念バックログ" (Concern Backlog) — a bug/refactor/risk sibling of the
 * idea box. Agents and users file concerns spotted OUTSIDE the current task's
 * scope instead of fixing them inline; each concern can later be turned into a
 * dedicated task. Backed by KnowledgeEntry (sourceType 'concern'); metadata
 * lives in tags so no schema change is needed.
 */
import { resolveDefaultThemeId } from './theme-resolution';
import {
  CONCERN_TYPES,
  CONCERN_SEVERITIES,
  CONCERN_STATUSES,
  normalizeConcernType,
  normalizeConcernSeverity,
} from './concern-backlog-types';

// Re-exported for backward compatibility — log-health-check.ts imports
// resolveDefaultThemeId from this module.
export { resolveDefaultThemeId };

// Type/constant/normalizer re-exports — moved to concern-backlog-types.ts (#888)
// so existing importers (routes, concern-recurrence-policy.ts, the generated
// guards file) keep working unchanged.
export {
  CONCERN_TYPES,
  CONCERN_SEVERITIES,
  CONCERN_STATUSES,
  normalizeConcernType,
  normalizeConcernSeverity,
};
export type {
  ConcernType,
  ConcernSeverity,
  ConcernStatus,
  LinkedIssueRef,
  ConcernEntry,
  SubmitConcernInput,
  ConcernFilingOutcome,
  ConcernFilingReason,
  ConcernFilingResult,
} from './concern-backlog-types';

// NOTE: split by responsibility (task 1958) — behaviour unchanged, import path kept.
export { submitConcern } from './concern-backlog-submit';
export { listConcerns, getConcern, getConcernStats } from './concern-backlog-queries';
export {
  markConcernResolved,
  setConcernStatus,
  deleteConcern,
  convertConcernToTask,
} from './concern-backlog-mutations';
