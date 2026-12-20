/**
 * workflow-cli-executor-verify-gate.screen-mock.test
 *
 * The check of the finished screen (#1919) on the path that runs after the agent's own run
 * (the CLI epilogue), through its real entry `resolveVerifyPhaseStatus` (task 1954). The commit/PR
 * step is a double; the screen-mock gate and its records are the real code over an in-memory DB.
 * Boundary rows: scenes 1-5, an already-open question, a lost status claim, and scene 6 — the answer
 * to a question raised on this path resumes through `applyScreenMockAnswer`.
 */
import { describe, it, expect, mock, beforeEach, afterEach } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  autoCommit,
  params,
  reviewReplan,
  resolveVerifyPhaseStatus,
} from './workflow-cli-executor-verify-gate.fixture';
import { createResultDb, pick } from './screen-mock/screen-mock-result.test-helpers';

// NOTE: Imported after the fixture on purpose. A static import is resolved before the fixture's
// mock.module and would load the real config (a Postgres connect that stalls every call ~8s).
const { prisma } = await import('../../config');

const createNotification = mock(async (_p: unknown) => ({}));
const notifyPending = mock(async (_p: unknown) => ({}));
mock.module('../communication/notification-service', () => ({
  createNotification,
  notifyIntakeQuestionPending: notifyPending,
}));

const { applyScreenMockAnswer } = await import('./screen-mock/screen-mock-result-answer');

const TASK_ID = 1919;
const receipt = {
  taskId: TASK_ID,
  executionId: null,
  evaluatedUpdatedAt: new Date(1),
  review: { verdict: { kind: 'unknown' } },
};
let db = createResultDb();
let dir: string;

// The fixture's prisma double serves the epilogue's own reads; the screen-mock records go to the
// in-memory db. Routed by cause so neither side sees the other's rows.
const fixtureFind = prisma.workflowTransition.findFirst as unknown as (a: unknown) => unknown;
const isScreenCause = (cause: unknown): boolean => {
  const list = typeof cause === 'string' ? [cause] : ((cause as { in?: string[] })?.in ?? []);
  return list.some((c) => c.startsWith('screen_'));
};
Object.assign(prisma.workflowTransition, {
  findFirst: async (a: { where: { cause?: unknown } }) =>
    isScreenCause(a.where.cause)
      ? db.prisma.workflowTransition.findFirst(a as never)
      : fixtureFind(a),
  count: (a: never) => db.prisma.workflowTransition.count(a),
  create: (a: never) => db.prisma.workflowTransition.create(a),
});
Object.assign(prisma.task, { updateMany: (a: never) => db.prisma.task.updateMany(a) });
Object.assign(prisma, {
  agentSession: {
    ...prisma.agentSession,
    findFirst: (a: never) => db.prisma.agentSession.findFirst(a),
  },
});

const rowsOf = (cause: string) => db.rows.filter((r) => r.cause === cause);
const input = () => ({ ...params(), taskId: TASK_ID, currentWfStatus: 'in_progress' });

function shoot() {
  mkdirSync(join(dir, '.wf-screens'), { recursive: true });
  // The PNG signature: only an image the window serves raises the question.
  writeFileSync(join(dir, '.wf-screens', 'result.png'), Buffer.from('iVBORw0KGgo=', 'base64'));
}

beforeEach(() => {
  db = createResultDb();
  db.state.task.workflowStatus = 'in_progress';
  dir = mkdtempSync(join(tmpdir(), 'cli-screen-result-'));
  db.state.worktreePath = dir;
  reviewReplan.mockResolvedValue({
    committed: false,
    reason: 'no_mismatch',
    completionReceipt: receipt as never,
  });
  createNotification.mockClear();
  notifyPending.mockClear();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('resolveVerifyPhaseStatus — screen-mock result gate', () => {
  it('scene1: asks and does not publish', async () => {
    shoot();
    const status = await resolveVerifyPhaseStatus(input());
    expect(autoCommit).toHaveBeenCalledTimes(0);
    expect(status).toBe('awaiting_question');
    expect(rowsOf('screen_result_question')).toHaveLength(1);
    expect(db.state.task.workflowStatus).toBe('awaiting_question');
    const meta = JSON.parse(rowsOf('screen_result_question')[0].metadata);
    expect(meta.receipt.taskId).toBe(TASK_ID);
    expect(rowsOf('screen_result_question')[0].fromStatus).toBe('in_progress');
    expect(notifyPending).toHaveBeenCalledTimes(1);
  });

  it('scene2: holds without screenshot', async () => {
    const status = await resolveVerifyPhaseStatus(input());
    expect(autoCommit).toHaveBeenCalledTimes(0);
    expect(status).toBe('in_progress');
    expect(rowsOf('screen_result_capture_missing')).toHaveLength(1);
    expect(rowsOf('screen_result_question')).toHaveLength(0);
    expect(createNotification).toHaveBeenCalledTimes(1);
  });

  it('scene3: confirmed proceeds', async () => {
    db.rows.push({
      id: 99,
      taskId: TASK_ID,
      fromStatus: 'awaiting_question',
      toStatus: 'verify_done',
      actor: 'user',
      cause: 'screen_result_confirmed',
      metadata: '{}',
      createdAt: new Date(),
    });
    await resolveVerifyPhaseStatus(input());
    expect(autoCommit).toHaveBeenCalledTimes(1);
    expect(rowsOf('screen_result_question')).toHaveLength(0);
  });

  // The diff here is the fixture's: no screen file (the diff side is screen-mock-result-nomock).
  it('scene4: no chosen mock proceeds', async () => {
    db = createResultDb({ chosenMock: false });
    db.state.task.workflowStatus = 'in_progress';
    await resolveVerifyPhaseStatus(input());
    expect(autoCommit).toHaveBeenCalledTimes(1);
    expect(db.rows).toHaveLength(0);
  });

  it('scene5: unreadable mock blocks publish', async () => {
    db.rows[0].metadata = JSON.stringify({ round: 1, mockId: 'm', summary: 's', html: '' });
    await expect(resolveVerifyPhaseStatus(input())).rejects.toThrow('cannot be used');
    expect(autoCommit).toHaveBeenCalledTimes(0);
  });

  it('a failed read of the records blocks publish and leaves the status alone', async () => {
    shoot();
    db.prisma.workflowTransition.findFirst = async () => {
      throw new Error('db down');
    };
    await expect(resolveVerifyPhaseStatus(input())).rejects.toThrow('db down');
    expect(autoCommit).toHaveBeenCalledTimes(0);
    expect(db.state.task.workflowStatus).toBe('in_progress');
  });

  it('open question is not asked twice', async () => {
    shoot();
    await resolveVerifyPhaseStatus(input());
    const status = await resolveVerifyPhaseStatus(input());
    expect(autoCommit).toHaveBeenCalledTimes(0);
    expect(status).toBe('awaiting_question');
    expect(rowsOf('screen_result_question')).toHaveLength(1);
  });

  it('lost claim holds', async () => {
    shoot();
    db.state.task.workflowStatus = 'blocked';
    const status = await resolveVerifyPhaseStatus(input());
    expect(autoCommit).toHaveBeenCalledTimes(0);
    expect(status).toBe('in_progress');
    expect(rowsOf('screen_result_question')).toHaveLength(0);
    expect(db.state.task.workflowStatus).toBe('blocked');
  });
});

describe('answer to a question raised on the CLI path', () => {
  it('resume after answer on CLI-raised question', async () => {
    shoot();
    await resolveVerifyPhaseStatus(input());
    const row = rowsOf('screen_result_question')[0];
    const meta = JSON.parse(row.metadata);
    const pipeline = mock(async (_p: unknown) => ({}));
    const result = await applyScreenMockAnswer({
      taskId: TASK_ID,
      actor: 'user',
      answer: '',
      selections: pick('ok'),
      meta,
      pauseId: 7,
      resumePipeline: pipeline,
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(result).toBe('confirmed');
    expect(pipeline).toHaveBeenCalledTimes(1);
    const started = pipeline.mock.calls[0][0] as {
      taskId: number;
      completionReceipt: { taskId: number };
    };
    expect(started.taskId).toBe(TASK_ID);
    expect(started.completionReceipt.taskId).toBe(TASK_ID);
    expect(rowsOf('screen_result_confirmed')).toHaveLength(1);
    expect(db.state.task.workflowStatus).toBe('verify_done');
  });
});
