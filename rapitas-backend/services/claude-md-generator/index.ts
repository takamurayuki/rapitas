/**
 * ClaudeMdGenerator
 *
 * Public surface of the services behind the "generate CLAUDE.md" windows.
 */
export { askAi, type Ask, type AskDeps, type AskInput, type AskResult } from './ai-call';
export { buildCandidatePrompt } from './candidates';
export { generateOptionCandidates, type CandidateResponse } from './option-candidates-service';
export { generateProposals, type ProposalsReply } from './proposals-service';
