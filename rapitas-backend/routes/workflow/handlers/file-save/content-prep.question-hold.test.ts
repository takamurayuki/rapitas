/**
 * content-prep — human-hold marker wiring
 *
 * The body handed to writeWorkflowFile already carries the marker, so the
 * persisted question reaches the decision inbox in one write.
 * Run this file on its own: bun's mock.module is process-global.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { fakeInboxStore } from '../../../../services/supervision/__tests__/decision-inbox-fakes';

let priorRounds = 0;
let written: string[] = [];
const noop = () => {};
const logger = { info: noop, warn: noop, error: noop, debug: noop };

mock.module('../../../../config/logger', () => ({ createLogger: () => logger, logger }));
mock.module('../../../../services/workflow/workflow-file-utils', () => ({
  sliceFromReportHeading: (content: string) => content,
  writeWorkflowFile: async (_taskId: number, _type: string, content: string) => {
    written.push(content);
    return content;
  },
}));
mock.module('../../../../services/workflow/workflow-plan-question-guard', () => ({
  checkPlanQuestionBudget: async () => ({
    allowed: priorRounds < 3,
    count: priorRounds,
    limit: 3,
    operatorCount: 0,
    operatorLimit: 3,
  }),
  blockPlanQuestionOverBudget: async () => {},
}));
mock.module('../../../../services/workflow/transition-recorder', () => ({
  recordTransition: async () => {},
}));
mock.module('../../../../services/workflow/phase-critic/critic-rejection-guard', () => ({
  checkRejectedResave: async () => ({ isResave: false }),
}));
mock.module(
  '../../../../services/workflow/ci-repair-round/no-diff-recovery/question-intercept',
  () => ({ interceptCiNoDiffQuestion: async () => null }),
);

const { prepareAndPersistContent } = await import('./content-prep');
const { collectSpecDecisions } =
  await import('../../../../services/supervision/decision-inbox-spec');

const question = (label: string) =>
  [
    '# 実装フェーズからの質問',
    '',
    '```json:options',
    JSON.stringify({
      questions: [
        {
          id: 'Q1',
          summary: 'PR の作成経路を記録するか',
          options: [
            { key: 'A', label },
            { key: 'B', label: '既存コードを流用する' },
          ],
          recommended: 'A',
          recommendedReason: '記録が残る',
        },
      ],
    }),
    '```',
  ].join('\n');

async function savedItems(content: string) {
  const out = await prepareAndPersistContent({
    taskId: 1537,
    fileType: 'question',
    body: { content },
    currentStatusForGuard: 'plan_approved',
  });
  expect(out.ok).toBe(true);
  expect(written).toHaveLength(1);
  const store = fakeInboxStore({
    findAwaitingQuestions: async () => [{ taskId: 1537, title: 't', content: written[0]! }],
  });
  return collectSpecDecisions(store);
}

beforeEach(() => {
  priorRounds = 3;
  written = [];
});

describe('question save past the budget', () => {
  test('a heavy recommendation is persisted marked and listed in the decision inbox', async () => {
    const items = await savedItems(question('PR のミラーに列を追加する'));
    expect(items).toMatchObject([{ taskId: 1537, kind: 'specDecision', recommended: 'A' }]);
  });

  test('a light recommendation is persisted as sent', async () => {
    const content = question('ログに残すだけにする');
    expect(await savedItems(content)).toEqual([]);
    expect(written[0]).toBe(content);
  });

  test('within budget a heavy recommendation is persisted as sent', async () => {
    priorRounds = 0;
    const content = question('PR のミラーに列を追加する');
    expect(await savedItems(content)).toEqual([]);
    expect(written[0]).toBe(content);
  });
});
