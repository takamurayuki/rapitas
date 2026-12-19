/**
 * review-hold-resolve.screen-result テスト
 *
 * The finished-screen check on the override path (#1977, scenes C1-C4): an override must not make a
 * PR for a screen-changing task before a person confirmed the result, and answering
 * 「このとおりでよい」 publishes the held override once. Entry: resolveReviewHold, then
 * applyScreenMockAnswer.
 */
import { describe, test, expect, mock, beforeEach, afterEach } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OverridePublisher } from './publish/override-publisher';
import {
  createResultDb,
  pick,
  resultPauseMeta,
} from './screen-mock/screen-mock-result.test-helpers';

const noop = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
let db = createResultDb();
const prismaProxy = new Proxy({}, { get: (_t, key) => db.prisma[key as keyof typeof db.prisma] });
mock.module('../../config/logger', () => ({ createLogger: () => noop, logger: noop }));
mock.module('../../config/database', () => ({ prisma: prismaProxy }));
mock.module('../../config', () => ({ prisma: prismaProxy, createLogger: () => noop }));
mock.module('../communication/notification-service', () => ({
  createNotification: async () => ({}),
  notifyIntakeQuestionPending: async () => ({}),
}));
const written: string[] = [];
mock.module('./workflow-file-utils', () => ({
  readWorkflowFile: async () => '# verify',
  writeWorkflowFile: async (_id: number, _t: string, body: string) => void written.push(body),
}));
const HOLD = {
  reason: 'unresolved_dispute' as const,
  detail: 'd',
  findings: [{ severity: 'minor' as const, summary: '命名', gating: false }],
  severity: 10,
};
mock.module('./review-hold', () => ({
  readReviewHold: async () => HOLD,
  clearReviewHold: async () => true,
  probeReviewHold: async () => ({ state: 'clear' }),
}));
mock.module('./review-hold-records', () => ({
  readCurrentOverrideTarget: async () => ({
    verifySha256: 'sha',
    worktreePath: '/wt',
    criteriaRevision: 'rev',
  }),
}));
mock.module('../agents/verification/review-diff-fingerprint', () => ({
  currentDiffFingerprint: async () => 'fp',
}));
mock.module('./verify-jury-completion', () => ({ recordJuryGateCompletion: async () => {} }));
mock.module('./transition-recorder', () => ({ recordTransition: async () => {} }));
const publishAfterReviewOverride = mock(async (..._a: unknown[]) => 'completed');
mock.module('./review-hold-publish', () => ({ publishAfterReviewOverride }));
mock.module('./verify-completion-inflight', () => ({ registerVerifyCompletion: () => {} }));

// Without a mock the diff decides (#2056); the task here changes no screen file.
mock.module('./screen-mock/screen-diff-check', () => ({
  checkScreenDiff: async () => ({ kind: 'none' }),
}));

const { resolveReviewHold } = await import('./review-hold-resolve');
const { applyScreenMockAnswer } = await import('./screen-mock/screen-mock-result-answer');
const { registerResultOverridePublisher } =
  await import('./screen-mock/screen-mock-result-override');
const claims = await import('./publish/override/override-publish-claim');
const { PNG_SIGNATURE } = await import('./screen-mock/screen-mock-result-image');

const performAutoCommitAndPR = mock(async () => ({}));
const publisher = {
  performAutoCommitAndPR,
  isNoChangeCompletion: () => false,
  handleVerifyGateBlocked: async () => ({}),
} as unknown as OverridePublisher;
registerResultOverridePublisher(publisher);

let dir: string;
const tick = () => new Promise((r) => setTimeout(r, 30));
const questions = () => db.rows.filter((r) => r.cause === 'screen_result_question');
const override = () =>
  resolveReviewHold({ taskId: 1919, action: 'override', resolvedBy: 'ui', publisher });
const answer = (key: string, text = '') =>
  applyScreenMockAnswer({
    taskId: 1919,
    actor: 'user',
    answer: text,
    selections: pick(key),
    meta: resultPauseMeta(),
    pauseId: 7,
  });

beforeEach(() => {
  claims.resetOverridePublishClaims();
  db = createResultDb();
  dir = mkdtempSync(join(tmpdir(), 'hold-result-'));
  db.state.worktreePath = dir;
  mkdirSync(join(dir, '.wf-screens'), { recursive: true });
  writeFileSync(join(dir, '.wf-screens', 'result.png'), Buffer.alloc(8, 1));
  written.length = 0;
  publishAfterReviewOverride.mockClear();
  performAutoCommitAndPR.mockClear();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('override with a chosen mock (C1)', () => {
  test('C1 override asks instead of publishing', async () => {
    const r = await override();
    expect(r).toMatchObject({ ok: true, action: 'override', outcome: 'result_check' });
    expect(questions()).toHaveLength(1);
    expect(db.state.task.workflowStatus).toBe('awaiting_question');
    expect(publishAfterReviewOverride).not.toHaveBeenCalled();
    expect(performAutoCommitAndPR).not.toHaveBeenCalled();
    expect(written[0]).toContain('json:screen-result');
  });

  test('releases the publication claim when only the check was asked', async () => {
    await override();
    // A fresh claim is not awaiting a withdrawn caller: cancelling the only holder removes the mark.
    expect(claims.isOverrideAwaitingVerifierRun(1919)).toBe(false);
  });

  test('C1 answered ok publishes once through applyScreenMockAnswer', async () => {
    await override();
    expect(await answer('ok')).toBe('confirmed');
    await tick();
    expect(publishAfterReviewOverride).toHaveBeenCalledTimes(1);
    const args = publishAfterReviewOverride.mock.calls[0] as unknown[];
    expect(args[2]).toMatchObject({ binding: { verifySha256: 'sha', diffFingerprint: 'fp' } });
    expect(args[3]).toBe(publisher);
    expect(db.state.task.workflowStatus).toBe('verify_done');
  });

  test('confirmed twice publishes once', async () => {
    await override();
    await answer('ok');
    await answer('ok');
    await tick();
    expect(publishAfterReviewOverride).toHaveBeenCalledTimes(1);
  });

  test('answered fix sends the reason back and publishes nothing', async () => {
    await override();
    expect(await answer('fix', '余白が違う')).toBe('resume');
    await tick();
    expect(publishAfterReviewOverride).not.toHaveBeenCalled();
    expect(db.rows.filter((r) => r.cause === 'screen_result_fix')).toHaveLength(1);
  });

  test('a missing screenshot holds the task and makes no PR', async () => {
    rmSync(join(dir, '.wf-screens'), { recursive: true, force: true });
    const r = await override();
    expect(r).toMatchObject({
      ok: true,
      outcome: 'result_check',
      workflowStatus: db.state.task.workflowStatus,
    });
    expect(db.state.task.workflowStatus).toBe('verify_done');
    expect(questions()).toHaveLength(0);
    expect(publishAfterReviewOverride).not.toHaveBeenCalled();
  });
});

describe('question body', () => {
  const block = () => {
    const m = /```json:screen-result\n([\s\S]*?)\n```/.exec(written[0] ?? '');
    return m ? (JSON.parse(m[1]) as Record<string, unknown>) : null;
  };

  test('gate writes json:screen-result with round and hasDark', async () => {
    await override();
    const b = block();
    expect(b?.round).toBe(1);
    expect(b?.imageUrl).toBe('/workflow/tasks/1919/screen-result/result?round=1');
    expect(b?.darkImageUrl).toBeNull();
    expect(Buffer.from(String(b?.htmlBase64), 'base64').toString()).toContain('mock');
    expect(written[0]?.indexOf('json:options')).toBeLessThan(
      written[0]?.indexOf('json:screen-result') ?? 0,
    );
  });

  test('offers the dark image only when the file exists', async () => {
    writeFileSync(join(dir, '.wf-screens', 'result-dark.png'), PNG_SIGNATURE);
    await override();
    expect(block()?.darkImageUrl).toBe('/workflow/tasks/1919/screen-result/result-dark?round=1');
  });

  test('offers no dark image for a file the window would refuse', async () => {
    writeFileSync(join(dir, '.wf-screens', 'result-dark.png'), Buffer.alloc(16, 1));
    await override();
    expect(block()?.darkImageUrl).toBeNull();
  });
});

describe('override that needs no check (C2, C3)', () => {
  test('C2 confirmed publishes without new question', async () => {
    await override();
    await answer('ok');
    await tick();
    publishAfterReviewOverride.mockClear();
    db.state.task.workflowStatus = 'verify_done';
    const r = await override();
    expect(r).toMatchObject({ ok: true, outcome: 'publishing' });
    expect(questions()).toHaveLength(1);
    expect(publishAfterReviewOverride).toHaveBeenCalledTimes(1);
  });

  test('C3 no mock publishes as before', async () => {
    db = createResultDb({ chosenMock: false });
    db.state.worktreePath = dir;
    const r = await override();
    expect(r).toMatchObject({ ok: true, outcome: 'publishing' });
    expect(questions()).toHaveLength(0);
    expect(publishAfterReviewOverride).toHaveBeenCalledTimes(1);
  });
});

describe('accept (C4)', () => {
  test('C4 accept unchanged: no result question is asked', async () => {
    const r = await resolveReviewHold({
      taskId: 1919,
      action: 'accept',
      resolvedBy: 'ui',
      publisher,
    }).catch(() => null);
    expect(questions()).toHaveLength(0);
    expect(publishAfterReviewOverride).not.toHaveBeenCalled();
    expect(r === null || (r.ok && r.action === 'accept')).toBe(true);
  });
});
