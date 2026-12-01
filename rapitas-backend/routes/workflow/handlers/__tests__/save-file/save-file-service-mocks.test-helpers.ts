/**
 * save-file-service-mocks.test-helpers
 *
 * Shared `mock.module` registrations for the services handleSaveFile calls,
 * exporting the mock functions the tests drive. Prisma, logger and error-class
 * mocks live in save-file-core-mocks.test-helpers.
 */
import { mock } from 'bun:test';

const { state } = await import('./save-file-core-mocks.test-helpers');

// 審査予約は専用の verify-review-guard.test.ts で検証する。
mock.module('../../file-save/verify-review-guard', () => ({
  guardVerifyReview: async (_taskId: number, status: string) => ({ ok: true, status }),
}));

// ---- resolveWorkflowDir / workflow-helpers mock ----
export const mockResolveWorkflowDir = mock(() => Promise.resolve<unknown>(null));
mock.module('../../../core/workflow-helpers', () => ({
  VALID_FILE_TYPES: ['research', 'question', 'plan', 'verify'],
  resolveWorkflowDir: mockResolveWorkflowDir,
  getFileInfo: mock(() => Promise.resolve({ exists: false })),
}));

// ---- writeWorkflowFile mock ----
// Tests set state.existingResearchContent to simulate a prior run's artifact on disk.
mock.module('../../../../../services/workflow/workflow-file-utils', () => ({
  // Echo the saved content so handler logic that inspects it (e.g. the research
  // "no change" verdict) sees the real body.
  writeWorkflowFile: mock((_dir: string, _ft: string, content: string) => Promise.resolve(content)),
  readWorkflowFile: mock((_dir: string, ft: string) =>
    Promise.resolve(ft === 'research' ? state.existingResearchContent : null),
  ),
  // Identity passthrough — the handler strips conversational preamble via this;
  // these tests pass already-clean bodies, so returning content as-is is faithful.
  sliceFromReportHeading: (content: string) => content,
}));

// ---- recordTransition mock ----
export const mockRecordTransition = mock((..._args: unknown[]) => Promise.resolve());
mock.module('../../../../../services/workflow/transition-recorder', () => ({
  recordTransition: mockRecordTransition,
}));

// ---- verifier-eligibility: an eligible, reported verifier (pinned in its own tests) ----
mock.module('../../../../../services/workflow/verifier-eligibility', () => ({
  holdIfVerifierIneligible: async () => ({ outcome: 'ok', judgement: { status: 'eligible' } }),
}));

// ---- checkWorkflowInvariants mock ----
export const mockCheckInvariants = mock((..._args: unknown[]) =>
  Promise.resolve([] as { code: string; message: string }[]),
);
mock.module('../../../../../services/workflow/workflow-invariants', () => ({
  checkWorkflowInvariants: mockCheckInvariants,
  normalizeWorkflowStatus: (s: string | null | undefined) => {
    if (s && s.trim().length > 0) return s.trim();
    return 'draft';
  },
}));

// ---- invariant-repair mock (task 766) ----
// Not these tests' concern (covered by invariant-repair.test.ts); stubbed so
// status-transition.ts's missing_file self-repair dispatch is a no-op here.
mock.module('../../../../../services/workflow/invariant-repair', () => ({
  repairMissingFile: mock(() => Promise.resolve({ repaired: false })),
}));

// ---- mojibake mock ----
mock.module('../../../../../utils/common/mojibake-detector', () => ({
  detectReplacementLoss: () => ({ detected: false }),
}));

// ---- learning/knowledge mocks ----
mock.module('../../../../../services/workflow/learning/workflow-learning-optimizer', () => ({
  recordWorkflowCompletion: mock(() => Promise.resolve()),
}));
mock.module('../../../../../services/memory/task-knowledge-extractor', () => ({
  extractKnowledgeFromTask: mock(() => Promise.resolve()),
}));

// ---- auto-commit mock (captured so tests can drive verificationBlocked) ----
export const mockPerformAutoCommitAndPR = mock(() => Promise.resolve<unknown>({}));
mock.module('../../../workflow-auto-commit', () => ({
  performAutoCommitAndPR: mockPerformAutoCommitAndPR,
}));

// ---- verify-self-repair mock (gate-failure bounce loop) ----
export const mockAttemptVerifyRepair = mock((..._args: unknown[]) =>
  Promise.resolve<unknown>({ bounced: false }),
);
mock.module('../../../../../services/workflow/verify-self-repair', () => ({
  attemptVerifyRepair: mockAttemptVerifyRepair,
}));

// ---- worktree-rebuild-recovery mock (history-contamination recovery) ----
// Default mirrors the real module's most common outcome in these fixtures
// (no plan.md → no offending files), so pre-existing tests keep their exact
// pre-recovery behavior: fall through to attemptVerifyRepair.
export const mockTryRecover = mock(() =>
  Promise.resolve<unknown>({ recovered: false, reason: 'no_offending_files' }),
);
export const mockNotifyRecoveryBlocked = mock(() => Promise.resolve());
mock.module('../../../../../services/workflow/worktree-rebuild-recovery', () => ({
  tryRecoverFromHistoryContamination: mockTryRecover,
  notifyRecoveryFallbackBlocked: mockNotifyRecoveryBlocked,
  attemptWorktreeRebuildRecovery: mock(() => Promise.resolve({ recovered: false })),
  WORKTREE_REBUILD_CAUSE: 'worktree_rebuilt',
}));

// ---- durable-blocked-write mock (recovery-exhausted blocked fallback) ----
export const mockWriteBlockedStatusDurable = mock(() => Promise.resolve(true));
mock.module('../../../../../services/workflow/durable-blocked-write', () => ({
  writeBlockedStatusDurable: mockWriteBlockedStatusDurable,
}));

// ---- phase-critic mock (research/plan critic gate) ----
export const mockApplyPhaseCriticGate = mock(() => Promise.resolve<unknown>({ bounced: false }));
mock.module('../../../../../services/workflow/phase-critic', () => ({
  applyPhaseCriticGate: mockApplyPhaseCriticGate,
}));

// ---- adversarial-diff-review mock ----
export const mockReviewDiffAdversarially = mock((..._args: unknown[]) =>
  Promise.resolve<unknown>(null),
);
mock.module('../../../../../services/agents/verification/adversarial-diff-review', () => ({
  reviewDiffAdversarially: mockReviewDiffAdversarially,
}));

// ---- completion-gate mock ----
mock.module('../../../../../services/workflow/completion-gate', () => ({
  evaluateCompletionGate: mock(() => Promise.resolve({ allow: true })),
  // Mimic the real detector closely enough for the handler test.
  researchConcludesNoChange: (c: string | null | undefined) =>
    !!c && /結論\s*[:：]\s*(?:[^\n]*)?(?:修正|対応|実装|変更)(?:は)?不要/.test(c),
}));

// ---- phase-output-validator mock (verify path + pollution guard) ----
export const mockValidateVerify = mock((): unknown => ({
  ok: true,
  missingSections: [],
  severity: 0,
  summary: 'ok',
}));
mock.module('../../../../../services/workflow/phase-output-validator', () => ({
  validateVerify: mockValidateVerify,
  // Fast-forward reuse check: any non-trivial body counts as reusable here;
  // the real validator's thresholds are covered by phase-output-reuse.test.ts.
  isReusableArtifact: (_ft: string, c: string) => !!c && c.trim().length >= 10,
  // Faithful-enough mirror of the real detector for the handler's reject guard.
  looksLogPolluted: (c: string | null | undefined) => {
    if (!c) return false;
    if (
      /\[System:\s*(?:init|thinking_tokens)\]|\[Claude Code\]\s*(?:Starting|Working|Process)|^\s*\[Result:\s*\w+|^\s*\{"type":\s*"|^\s*data:\s*\{/im.test(
        c,
      )
    )
      return true;
    const ne = c.split(/\r?\n/).filter((l) => l.trim());
    const noisy = ne.filter((l) =>
      /^\s*\[(Tool|Tool Done|Tool Error|Command|エージェント|実行開始)/i.test(l),
    ).length;
    return noisy >= 6 || (ne.length > 0 && noisy / ne.length >= 0.2);
  },
}));

// ---- plan-auto-approve mock ----
mock.module('../../../../../services/workflow/plan-auto-approve', () => ({
  maybeAutoApprovePlan: mock(() => Promise.resolve({ autoApproved: false })),
}));
