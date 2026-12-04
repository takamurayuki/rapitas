/**
 * Decision inbox test fakes
 *
 * In-memory stand-ins for the inbox stores so each kind can be tested without a database.
 */
import type { InboxStore, PrCandidate, PrDecisionState } from '../decision-inbox-types';

/**
 * Builds an {@link InboxStore} with every list empty unless overridden. The
 * DB counts default to "every classified record still exists".
 */
export function fakeInboxStore(overrides: Partial<InboxStore> = {}): InboxStore {
  const store: InboxStore = {
    findHaltedTasks: async () => [],
    findSecurityTitledTasks: async () => [],
    findAwaitingQuestions: async () => [],
    findOpenPrCandidates: async () => [],
    hasAppApproval: async () => false,
    // The classified records always exist in the fake, as they do in a quiet DB.
    countTasksById: async (ids) => ids.length,
    countQuestionItems: async (ids) => ids.length,
    countOpenPrs: async (prs) => prs.length,
    ...overrides,
  };
  return store;
}

/** A PR candidate with defaults for the fields a test does not care about. */
export function prCandidate(
  over: Partial<PrCandidate> & { taskId: number; prNumber: number },
): PrCandidate {
  return { integrationId: 1, repository: 'o/r', cwd: '/repo', ...over };
}

/** An open PR state; reviews default to none. */
export function openPr(files: string[], over: Partial<PrDecisionState> = {}): PrDecisionState {
  return { state: 'OPEN', files, headSha: 'head1', reviews: [], ...over };
}

const FENCE = '```';

/** A question.md body with a json:options block built from the given questions. */
export function questionBody(
  questions: Array<{
    id?: string;
    options: Array<{ key: string; mutatesGate?: boolean; requiresOperatorAction?: boolean }>;
    recommended?: string;
    recommendedReason?: string;
  }>,
  heading = '# 質問',
): string {
  const block = {
    questions: questions.map((q, i) => ({
      id: q.id ?? `Q${i + 1}`,
      summary: `要約${i + 1}`,
      options: q.options.map((o) => ({ label: `選択肢${o.key}`, consequence: '', ...o })),
      freeTextRequired: false,
      recommended: q.recommended ?? '',
      recommendedReason: q.recommendedReason ?? '',
    })),
  };
  return `${heading}\n\n${FENCE}json:options\n${JSON.stringify(block)}\n${FENCE}\n`;
}
