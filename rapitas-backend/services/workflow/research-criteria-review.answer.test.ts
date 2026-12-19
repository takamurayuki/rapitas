/**
 * research-criteria-review.answer.test
 *
 * The person's answer to a criteria question: the chosen rewrite is written,
 * and the options block the screen reads parses (#1561).
 */
import { describe, it, expect, mock, beforeEach } from 'bun:test';

type Row = Record<string, unknown>;
let row: Row | null = null;
const taskUpdate = mock(async (_a: unknown) => ({}));
const prismaStub = { task: { findUnique: async () => row, update: taskUpdate } };
mock.module('../../config', () => ({ prisma: prismaStub }));
// NOTE: #1632 — the research step now reads the mode settings (workflow-mode-config
// imports config/database); without this the real client is opened and times out.
mock.module('../../config/database', () => ({ prisma: prismaStub }));
mock.module('../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));
const written: Array<{ type: string; body: string }> = [];
mock.module('./workflow-file-utils', () => ({
  writeWorkflowFile: async (_id: number, type: string, body: string) => {
    written.push({ type, body });
  },
}));
const recordTransition = mock(async (_p: Record<string, unknown>) => undefined);
mock.module('./transition-recorder', () => ({ recordTransition }));
mock.module('../communication/notification-service', () => ({
  notifyIntakeQuestionPending: async () => undefined,
}));
const writeTaskCriteria = mock(async (_db: unknown, _input: Record<string, unknown>) => ({
  ok: true,
  revision: 'rev-after',
}));
mock.module('../task/task-criteria-write', () => ({ writeTaskCriteria }));

const { settleCriteriaFromResearch, applyCriteriaReviewSelection, CRITERIA_QUESTION_ID } =
  await import('./research-criteria-review');

const task = (over: Row = {}): Row => ({
  id: 7,
  title: 'ログに理由を残す',
  workflowStatus: 'research_done',
  acceptanceCriteria: '["dev-pull.test.cjs のテストが通る"]',
  autoCreatedFromBacklog: false,
  agentGenerated: false,
  theme: { isDevelopment: true },
  ...over,
});

const research = (block: object | null) =>
  ['# 調査', '## 完了条件の点検', '...'].join('\n') +
  (block ? `\n\`\`\`json criteria-review\n${JSON.stringify(block)}\n\`\`\`\n` : '');

const REVISE = {
  verdict: 'revise',
  findings: [{ index: 0, kind: 'unverifiable', problem: '12件が変更前から落ちる' }],
  proposed: ['変更前に通っていたテストが変更後も通る'],
};
beforeEach(() => {
  row = task();
  written.length = 0;
  writeTaskCriteria.mockClear();
});

describe('applying the answer', () => {
  const meta = { proposedCriteria: ['変更前に通っていたテストが変更後も通る'] };

  it('writes the rewrite when the person picked it', async () => {
    const applied = await applyCriteriaReviewSelection(7, meta, [
      { questionId: CRITERIA_QUESTION_ID, selectedKey: 'adopt' },
    ]);
    expect(applied).toBe(true);
    expect(writeTaskCriteria.mock.calls[0][1]).toMatchObject({
      taskId: 7,
      next: { acceptanceCriteria: meta.proposedCriteria },
    });
  });

  const adoptAnswer = [{ questionId: CRITERIA_QUESTION_ID, selectedKey: 'adopt' }];
  const mark = { rapiDelegation: { category: 'criteria_adoption', activationId: 'a' } };

  it('自動の回答は期待する版を指定し、版が無ければ書かない', async () => {
    for (const answerMeta of [{ reason: 'auto_recommended' }, mark]) {
      writeTaskCriteria.mockClear();
      const versioned = { ...meta, criteriaRevision: 'rev-asked' };
      await applyCriteriaReviewSelection(7, versioned, adoptAnswer, answerMeta);
      expect(writeTaskCriteria.mock.calls[0][1]).toMatchObject({
        expectedCriteriaRevision: 'rev-asked',
      });
      writeTaskCriteria.mockClear();
      expect(await applyCriteriaReviewSelection(7, meta, adoptAnswer, answerMeta)).toBe(false);
      expect(writeTaskCriteria).not.toHaveBeenCalled();
    }
  });

  // 2069 (2026-12-20): the no-reply timeout adopted the rewrite and the record said a person
  // had chosen it, so a later read of "who decided" was wrong.
  it('誰が選んだかを、人・時間切れ・ラピで分けて記録する', async () => {
    const versioned = { ...meta, criteriaRevision: 'rev-asked' };
    const cases: Array<[Record<string, unknown> | undefined, string]> = [
      [undefined, 'person'],
      [{ reason: 'auto_recommended' }, 'timeout'],
      [mark, 'rapi'],
    ];
    for (const [answerMeta, chosenBy] of cases) {
      recordTransition.mockClear();
      await applyCriteriaReviewSelection(7, versioned, adoptAnswer, answerMeta);
      const adopted = recordTransition.mock.calls
        .map((call) => call[0])
        .find((p) => p.cause === 'criteria_review_adopted');
      expect((adopted?.metadata as Record<string, unknown>).chosenBy).toBe(chosenBy);
    }
  });

  it('人の回答は版を指定しない', async () => {
    await applyCriteriaReviewSelection(7, { ...meta, criteriaRevision: 'rev-asked' }, adoptAnswer);
    expect(writeTaskCriteria.mock.calls[0][1]).not.toHaveProperty('expectedCriteriaRevision');
  });

  it('leaves the criteria alone for any other answer', async () => {
    expect(
      await applyCriteriaReviewSelection(7, meta, [
        { questionId: CRITERIA_QUESTION_ID, selectedKey: 'keep' },
      ]),
    ).toBe(false);
    expect(await applyCriteriaReviewSelection(7, meta, undefined)).toBe(false);
    expect(
      await applyCriteriaReviewSelection(7, {}, [
        { questionId: CRITERIA_QUESTION_ID, selectedKey: 'adopt' },
      ]),
    ).toBe(false);
    expect(writeTaskCriteria).not.toHaveBeenCalled();
  });
});

// The screen reads the block through the shared parser; a block it rejects
// would quietly fall back to the bare free-text box this change removes.
describe('the block the screen reads', () => {
  it('parses as choices for a fixable review and as a form for a missing purpose', async () => {
    const { parseQuestionOptionsBlock } = await import('./question-options-parser');
    await settleCriteriaFromResearch(
      7,
      research({
        ...REVISE,
        proposed: ['dev-pull.test.cjs のテストが通る', '失敗の理由がログに残る'],
      }),
    );
    const fixable = parseQuestionOptionsBlock(written[0].body);
    expect(fixable?.questions[0]).toMatchObject({ recommended: 'adopt', freeTextRequired: false });

    written.length = 0;
    row = task({ acceptanceCriteria: '["使いやすくなっていること"]' });
    await settleCriteriaFromResearch(
      7,
      research({
        verdict: 'revise',
        findings: [{ index: 0, kind: 'ambiguous', problem: '基準が無い' }],
        proposed: ['期限順で並ぶ'],
      }),
    );
    const purpose = parseQuestionOptionsBlock(written[0].body);
    expect(purpose?.questions[0]).toMatchObject({ freeTextRequired: true, options: [] });
  });
});
