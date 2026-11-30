/**
 * assistant/evidence
 *
 * Public API of ラピ's decision evidence (task 1606): gather it, answer a
 * question with or without it, and render it for prompts and the UI.
 */
export {
  gatherDecisionEvidence,
  EVIDENCE_MAX_CHARS,
  KNOWLEDGE_RECALL_LIMIT,
} from './gather-decision-evidence';
export { answerQuestionWithEvidence } from './answer-question';
export type { AnswerChooser, AnswerQuestionInput, RapiAnswer } from './answer-question';
export {
  EVIDENCE_NONE_TEXT,
  EVIDENCE_UNAVAILABLE_TEXT,
  toEvidenceView,
  wrapEvidenceForPrompt,
} from './evidence-render';
export { RELEVANCE_FLOOR, RELEVANCE_WEIGHTS, EVIDENCE_LIMITS } from './evidence-relevance';
export type {
  DecisionKind,
  DecisionTarget,
  EvidenceBundle,
  EvidenceItem,
  EvidenceView,
} from './evidence-types';
