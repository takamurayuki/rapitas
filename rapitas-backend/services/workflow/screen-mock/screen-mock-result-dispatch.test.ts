/**
 * screen-mock-result-dispatch.test
 *
 * A person's answer to the result question (#1919) through the existing entry
 * applyQuestionAnswerByKind (the HTTP answer-question route): 「このとおりでよい」 starts the
 * commit/PR pipeline once and does not resume the implementer; 「直してほしい」 keeps the reason
 * and resumes the implementer; a refused answer changes nothing.
 */
import { describe, it, expect, mock, beforeEach } from 'bun:test';
import { createResultDb, pick, resultPauseMeta } from './screen-mock-result.test-helpers';

const noopLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
let db = createResultDb();
const pause = () => ({
  id: 77,
  cause: 'screen_result_question',
  fromStatus: 'verify_done',
  metadata: JSON.stringify(resultPauseMeta(1)),
});
const realConfig = await import('../../../config');
mock.module('../../../config', () => ({
  ...realConfig,
  prisma: new Proxy(
    {},
    {
      get: (_t, key) => {
        if (key !== 'workflowTransition') return db.prisma[key as keyof typeof db.prisma];
        const wt = db.prisma.workflowTransition;
        // The pause lookup (by toStatus) finds the open question; the rest is the fake.
        return {
          ...wt,
          findFirst: async (a: { where: { toStatus?: string } }) =>
            a.where.toStatus === 'awaiting_question' ? pause() : wt.findFirst(a as never),
        };
      },
    },
  ),
  createLogger: () => noopLogger,
}));
mock.module('../../../config/logger', () => ({ createLogger: () => noopLogger }));
const realErrors = await import('../../../middleware/error-handler');
mock.module('../../../middleware/error-handler', () => ({ ...realErrors }));
let stopping = false;
mock.module('../publication-cancellation-guard', () => ({
  isLatestExecutionCancelled: async () => stopping,
}));
const resume = mock(async (_p: unknown) => ({
  taskId: 1919,
  fromStatus: 'awaiting_question',
  toStatus: 'plan_approved',
  source: 'transition_metadata',
}));
mock.module('../../../routes/workflow/handlers/workflow-handlers-resume-continuation', () => ({
  applyResumeFromQuestionAnswerLocked: resume,
}));
const pipeline = mock(async (_p: unknown) => ({}));
mock.module('../../../routes/workflow/handlers/file-save/verify-commit-pr-pipeline', () => ({
  runVerifyCommitPrPipeline: pipeline,
}));
const realFiles = await import('../workflow-file-utils');
mock.module('../workflow-file-utils', () => ({
  ...realFiles,
  readWorkflowFile: async () => '# verify',
  writeWorkflowFile: async () => '',
}));
const realNotifications = await import('../../communication/notification-service');
mock.module('../../communication/notification-service', () => ({
  ...realNotifications,
  createNotification: async () => ({}),
  notifyIntakeQuestionPending: async () => ({}),
}));

const { applyQuestionAnswerByKind } =
  await import('../../../routes/workflow/handlers/workflow-handlers-resume-dispatch');
const { gateScreenMockResult } = await import('./screen-mock-result-question');
const { mkdirSync, mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
const { tmpdir } = await import('node:os');
const { join } = await import('node:path');

const tick = () => new Promise((r) => setTimeout(r, 30));
const answer = (key: string, text = '', extra: Record<string, unknown> = {}) =>
  applyQuestionAnswerByKind({
    taskId: 1919,
    actor: 'user',
    answer: text,
    sourceLabel: 'ユーザー選択',
    selections: pick(key),
    ...extra,
  });

let dir: string;
beforeEach(async () => {
  db = createResultDb();
  dir = mkdtempSync(join(tmpdir(), 'screen-result-dispatch-'));
  mkdirSync(join(dir, '.wf-screens'));
  // The PNG signature: only an image the window serves raises the question.
  writeFileSync(join(dir, '.wf-screens', 'result.png'), Buffer.from('iVBORw0KGgo=', 'base64'));
  db.state.worktreePath = dir;
  stopping = false;
  resume.mockClear();
  pipeline.mockClear();
  await gateScreenMockResult({
    taskId: 1919,
    completionReceipt: { taskId: 1919, evaluatedUpdatedAt: new Date(1), review: {} } as never,
  });
  db.state.task.workflowStatus = 'awaiting_question';
});

describe('applyQuestionAnswerByKind — result question', () => {
  it('answering through the dispatch applies ok and fix', async () => {
    const ok = await answer('ok');
    expect(ok.toStatus).toBe('verify_done');
    expect(resume).not.toHaveBeenCalled();
    await tick();
    expect(pipeline).toHaveBeenCalledTimes(1);

    db.state.task.workflowStatus = 'awaiting_question';
    const fix = await answer('fix', '色が違う');
    expect(fix.toStatus).toBe('plan_approved');
    expect(resume).toHaveBeenCalledTimes(1);
    expect(db.rows.filter((r) => r.cause === 'screen_result_fix')).toHaveLength(1);
    rmSync(dir, { recursive: true, force: true });
  });

  it('a fix without a reason is refused and changes nothing', async () => {
    await expect(answer('fix', '　')).rejects.toThrow();
    expect(resume).not.toHaveBeenCalled();
    expect(pipeline).not.toHaveBeenCalled();
    expect(db.rows.filter((r) => r.cause === 'screen_result_fix')).toHaveLength(0);
    expect(db.state.task.workflowStatus).toBe('awaiting_question');
  });

  it('a fix answered while the task is stopping is refused and records nothing', async () => {
    stopping = true;
    await expect(answer('fix', '色が違う')).rejects.toThrow();
    expect(resume).not.toHaveBeenCalled();
    expect(db.rows.filter((r) => r.cause === 'screen_result_fix')).toHaveLength(0);
  });
});
