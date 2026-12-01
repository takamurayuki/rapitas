/**
 * split-exclusion barrel
 *
 * Re-exports the filtering of decisions a split did not carry into a task.
 */
export {
  INVESTIGATION_DECISION_HEADING,
  EXCLUDED_DECISION_HEADING,
  DESIGN_QUESTION_CAUSE,
  decisionSummary,
  readDecisionSummary,
  rewriteLegacyDecisions,
  stripInvestigationLines,
  readExcludedSummaries,
  dropExcludedDecisionLines,
  filterExcludedAnswers,
} from './split-exclusion';
