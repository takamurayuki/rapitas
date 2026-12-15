/**
 * phase-timeline.awaiting-ci.test
 *
 * The phase-timeline route says when a task is parked for CI and its required
 * merge, so the header does not read 進行中 with no agent running.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

const noop = { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} };
mock.module('../../config/logger', () => ({ createLogger: () => noop, logger: noop }));

let task: Record<string, unknown> = {};
let latestCause = '';
let causeUnreadable = false;
const prisma = {
  developerModeConfig: { findUnique: async () => null },
  workflowTransition: {
    findMany: async () => [],
    findFirst: async () => {
      if (causeUnreadable) throw new Error('database is locked');
      return { cause: latestCause };
    },
  },
  workflowFile: { findFirst: async () => null },
  task: { findUnique: async () => task },
  agentExecutionLog: { findMany: async () => [] },
};
mock.module('../../config', () => ({ prisma }));
mock.module('../../config/database', () => ({ prisma }));

const { default: routes } = await import('./phase-timeline.routes');

const read = async () =>
  (await (
    await routes.handle(new Request('http://localhost/workflow/tasks/42/phase-timeline'))
  ).json()) as { success: boolean; taskStatus: string; awaitingCi?: boolean };

beforeEach(() => {
  task = { status: 'in-progress', workflowStatus: 'verify_done', haltReason: null };
  latestCause = 'verify_awaiting_required_merge';
  causeUnreadable = false;
});

describe('GET /workflow/tasks/:taskId/phase-timeline — awaitingCi', () => {
  test('CI 待ちのタスクは awaitingCi を返す', async () => {
    expect(await read()).toMatchObject({ success: true, awaitingCi: true });
  });

  test('別の遷移が最新なら false', async () => {
    latestCause = 'ci_repair';
    expect((await read()).awaitingCi).toBe(false);
  });

  test('マージ後は false', async () => {
    task = { status: 'done', workflowStatus: 'completed', haltReason: null };
    expect(await read()).toMatchObject({ taskStatus: 'done', awaitingCi: false });
  });

  test('遷移を読めなければ false のまま応答する', async () => {
    causeUnreadable = true;
    expect(await read()).toMatchObject({ success: true, awaitingCi: false });
  });
});
