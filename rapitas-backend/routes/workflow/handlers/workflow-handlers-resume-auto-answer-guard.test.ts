/**
 * workflow-handlers-resume-auto-answer-guard テスト（task 1537）
 *
 * 無応答の自動採用が、判断の後に質問が差し替わった・人が先に回答した・質問が
 * 人の判断を要するものになった場合に、旧ラウンドへの追記とシステム回答を
 * 行わないことを、ロック内の再確認と回答スロットの条件付き取得で確かめる。
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

const FENCE = '```';
const plain = `# 確認\n\n${FENCE}json:options\n${JSON.stringify({
  questions: [{ id: 'Q1', summary: 's', options: [{ key: 'A', label: 'a' }], recommended: 'A' }],
})}\n${FENCE}`;
const gated = plain.replace('"label":"a"', '"label":"a","mutatesGate":true');

const at = new Date(5000);
let file: { id: number; sha256: string; updatedAt: Date; content: string } | null = null;
let taskRow = { workflowStatus: 'awaiting_question', updatedAt: at };
const updateManyCalls: Array<Record<string, unknown>> = [];
const noop = () => {};
mock.module('../../../config', () => ({
  prisma: {
    workflowFile: { findFirst: async () => file },
    task: {
      updateMany: async (args: { where: { workflowStatus: string; updatedAt?: Date } }) => {
        updateManyCalls.push(args.where);
        const ok =
          taskRow.workflowStatus === args.where.workflowStatus &&
          (!args.where.updatedAt || args.where.updatedAt.getTime() === taskRow.updatedAt.getTime());
        return { count: ok ? 1 : 0 };
      },
    },
  },
  createLogger: () => ({ info: noop, warn: noop, error: noop, debug: noop }),
}));
const writes = mock(async (..._a: unknown[]) => '');
mock.module('../../../services/workflow/workflow-file-utils', () => ({
  writeWorkflowFile: writes,
  readWorkflowFile: async () => null,
  resolveWorkflowDir: async () => '/tmp',
  archiveWorkflowFile: async () => {},
  cleanupRootWorkflowFiles: async () => {},
  looksLikeAgentLog: () => false,
  sliceFromReportHeading: (t: string) => t,
  extractMarkdownFromOutput: () => null,
  OpenSubtasksError: class extends Error {},
  WorkflowFileVersionConflictError: class extends Error {},
}));

const { assertAutoAnswerStillCurrent, appendAutoAnswerNote } =
  await import('./workflow-handlers-resume-auto-answer-guard');
const { claimQuestionAnswerSlot } = await import('./workflow-handlers-resume-dispatch');

const snapshot = () => ({
  pauseTransitionId: 9,
  file: { id: 1, sha256: 'v1', updatedAt: at, content: plain },
  taskUpdatedAt: at,
  noteBlock: '\n\n## 自動採用',
});

beforeEach(() => {
  file = { id: 1, sha256: 'v1', updatedAt: at, content: plain };
  taskRow = { workflowStatus: 'awaiting_question', updatedAt: at };
  updateManyCalls.length = 0;
  writes.mockClear();
});

describe('assertAutoAnswerStillCurrent', () => {
  test('the same pause and file version pass', async () => {
    await expect(assertAutoAnswerStillCurrent(1, snapshot(), 9)).resolves.toBeUndefined();
  });

  test('a newer pause (a new question round) is stale', async () => {
    await expect(assertAutoAnswerStillCurrent(1, snapshot(), 10)).rejects.toMatchObject({
      code: 'auto_answer_stale',
    });
  });

  test('a replaced or edited question.md is stale', async () => {
    file = { id: 1, sha256: 'v2', updatedAt: new Date(6000), content: plain };
    await expect(assertAutoAnswerStillCurrent(1, snapshot(), 9)).rejects.toMatchObject({
      code: 'auto_answer_stale',
    });
    file = null;
    await expect(assertAutoAnswerStillCurrent(1, snapshot(), 9)).rejects.toMatchObject({
      code: 'auto_answer_stale',
    });
  });

  test('a question that now needs a person is refused', async () => {
    file = { id: 1, sha256: 'v1', updatedAt: at, content: gated };
    await expect(assertAutoAnswerStillCurrent(1, snapshot(), 9)).rejects.toMatchObject({
      code: 'auto_answer_needs_human',
    });
  });
});

describe('claim on the snapshot, then the versioned note', () => {
  test('a person answering first (task updated since the scan) loses the slot for the auto-answer', async () => {
    taskRow = { workflowStatus: 'awaiting_question', updatedAt: new Date(7000) };
    await expect(claimQuestionAnswerSlot(1, at)).rejects.toMatchObject({
      code: 'question_already_answered',
    });
    expect(writes).not.toHaveBeenCalled();
  });

  test('a person’s own answer claims without a snapshot, as before', async () => {
    taskRow = { workflowStatus: 'awaiting_question', updatedAt: new Date(7000) };
    await expect(claimQuestionAnswerSlot(1)).resolves.toBeUndefined();
    expect(updateManyCalls[0]).not.toHaveProperty('updatedAt');
  });

  test('the note is written against the judged file version only', async () => {
    await appendAutoAnswerNote(1, snapshot());
    expect(writes).toHaveBeenCalledWith(1, 'question', `${plain}\n\n## 自動採用`, {
      id: 1,
      sha256: 'v1',
      updatedAt: at,
    });
  });
});
