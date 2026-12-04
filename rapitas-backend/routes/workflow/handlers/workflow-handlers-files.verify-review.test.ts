/**
 * workflow-handlers-files.verify-review.test
 *
 * Task 1687, handler wiring only (the stages are stubbed here; each has its own
 * tests): the review reservation the guard hands out lives exactly until the
 * save request answers — on success and on a thrown stage alike — and
 * GET .../files reports `verifyReview` so a UI can tell "審査中" / held apart
 * from an ordinary in_progress.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

const noop = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../../config/logger', () => ({ createLogger: () => noop, logger: noop }));

let taskRow: { workflowStatus: string | null; haltReason: string | null } | null = null;
mock.module('../../../config', () => ({
  prisma: { task: { findUnique: async () => taskRow } },
}));
mock.module('../core/workflow-helpers', () => ({
  VALID_FILE_TYPES: ['research', 'question', 'plan', 'verify'],
  resolveWorkflowDir: async () => ({
    task: { workflowStatus: 'in_progress', id: 1 },
    categoryId: null,
    themeId: null,
  }),
  getFileInfo: async () => ({ exists: false }),
}));
mock.module('../../../services/workflow/verify-round', () => ({
  recordVerifyRoundInBackground: () => {},
}));

const releaseReview = mock(() => {});
let transitionError: Error | null = null;
mock.module('./file-save', () => ({
  validateFileType: (t: string) => t,
  resolveTargetTask: async () => ({ task: { workflowStatus: 'in_progress', workflowMode: null } }),
  guardStatusTransition: async () => ({ ok: true, status: 'in_progress', releaseReview }),
  guardParentSubtasksTerminal: async () => {},
  prepareAndPersistContent: async () => ({
    ok: true,
    content: 'verify',
    fileLanguage: 'ja',
    savedContent: 'verify',
  }),
  computeAndApplyStatusTransition: async () => {
    if (transitionError) throw transitionError;
    return { newStatus: 'verify_done' };
  },
  runPhaseCriticGate: async (p: { newStatus?: string }) => ({
    newStatus: p.newStatus,
    criticRejection: null,
  }),
  runPlanPostProcessing: async (p: { newStatus?: string }) => ({
    newStatus: p.newStatus,
    autoApproved: false,
    splitResult: null,
  }),
  runVerifyPostSaveAutomation: async () => ({
    newStatus: 'in_progress',
    taskMarkedDone: false,
    autoCommitPRResult: {},
    reviewOutcome: 'held',
  }),
}));

const { handleSaveFile, handleGetFiles } = await import('./workflow-handlers-files');
const { reserveVerifyReview, resetVerifyReviewReservations } =
  await import('../../../services/workflow/verify-review-pending');

const save = () =>
  handleSaveFile({
    params: { taskId: '1', fileType: 'verify' },
    body: 'verify',
    set: { status: 200 },
  }) as Promise<Record<string, unknown>>;
const getFiles = () =>
  handleGetFiles({ params: { taskId: '1' }, set: { status: 200 } }) as Promise<{
    verifyReview: string | null;
    workflowStatus: string | null;
  }>;

beforeEach(() => {
  releaseReview.mockClear();
  transitionError = null;
  taskRow = { workflowStatus: 'in_progress', haltReason: null };
  resetVerifyReviewReservations();
});

describe('handleSaveFile — the review reservation (task 1687)', () => {
  test('is released once the save answers, and the answer carries the review outcome', async () => {
    const res = await save();
    expect(releaseReview).toHaveBeenCalledTimes(1);
    expect(res).toMatchObject({ workflowStatus: 'in_progress', reviewOutcome: 'held' });
  });

  test('is released when a stage throws, and the error still reaches the caller', async () => {
    transitionError = new Error('stage failed');
    await expect(save()).rejects.toThrow('stage failed');
    expect(releaseReview).toHaveBeenCalledTimes(1);
  });
});

describe('handleGetFiles — verifyReview (task 1687)', () => {
  test('null for an ordinary in_progress task', async () => {
    expect((await getFiles()).verifyReview).toBeNull();
  });

  test('pending while a verify.md of the task is reserved for review', async () => {
    const release = reserveVerifyReview(1);
    try {
      expect(await getFiles()).toMatchObject({
        verifyReview: 'pending',
        workflowStatus: 'in_progress',
      });
    } finally {
      release?.();
    }
  });

  test('held while a review hold waits at in_progress', async () => {
    taskRow = { workflowStatus: 'in_progress', haltReason: 'awaiting_review_decision' };
    expect((await getFiles()).verifyReview).toBe('held');
  });

  test('null (not an error) when the task row cannot be read', async () => {
    taskRow = null;
    expect((await getFiles()).verifyReview).toBeNull();
  });
});
