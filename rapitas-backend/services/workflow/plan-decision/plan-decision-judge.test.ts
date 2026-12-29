/**
 * plan-decision-judge.test
 *
 * Only an explicit empty list agrees; a conflict needs quotes that exist; every
 * other reply or failure is indeterminate.
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';
import { aiClientStub } from '../../../tests/helpers/ai-client-stub';

const noop = () => {};
const logger = { info: noop, warn: noop, error: noop, debug: noop };
mock.module('../../../config/logger', () => ({ createLogger: () => logger, logger }));

let respond = async (): Promise<{ content: string; tokensUsed: number }> => ({
  content: '{"conflicts": []}',
  tokensUsed: 1,
});
const callers: Array<string | undefined> = [];
mock.module('../../../utils/ai-client', () =>
  aiClientStub({
    sendAIMessage: (opts?: { caller?: string }) => {
      callers.push(opts?.caller);
      return respond();
    },
  }),
);

const { parseJudgeReply, judgePlanAgainstDecisions } = await import('./plan-decision-judge');

const DECISIONS = [
  { id: 'D1', source: 'description' as const, text: '- **掃除**は `runner` が行う' },
];
const PLAN = '## 却下案\n- runner が掃除する案は\n**採らない**。';
const conflict = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    conflicts: [
      {
        decisionId: 'D1',
        decisionQuote: '掃除は runner が行う',
        planQuote: 'runner が掃除する案は採らない',
        kind: 'rejected',
        reason: 'r',
        ...over,
      },
    ],
  });

beforeEach(() => {
  callers.length = 0;
  respond = async () => ({ content: '{"conflicts": []}', tokensUsed: 1 });
});

describe('parseJudgeReply', () => {
  test('explicit empty list, also inside a code fence → consistent', () => {
    const fenced = '```json\n{"conflicts": []}\n```';
    expect(parseJudgeReply(fenced, PLAN, DECISIONS).result).toBe('consistent');
  });

  test('quotes match across bold, backticks and line breaks', () => {
    expect(parseJudgeReply(conflict(), PLAN, DECISIONS).result).toBe('conflict');
  });

  test.each([
    ['not JSON', '問題ありません'],
    ['empty reply', ''],
    ['no conflicts key', '{}'],
    ['plan quote not in the plan', conflict({ planQuote: '存在しない引用の文章です' })],
    ['decision quote not in the decision', conflict({ decisionQuote: '存在しない引用の文章です' })],
    ['quote shorter than 8 characters', conflict({ planQuote: 'runner' })],
    ['unknown decision id', conflict({ decisionId: 'D9' })],
    ['unknown kind', conflict({ kind: 'other' })],
    ['null entry', '{"conflicts":[null]}'],
  ])('%s → indeterminate', (_name, reply) => {
    expect(parseJudgeReply(reply, PLAN, DECISIONS).result).toBe('indeterminate');
  });
});

describe('judgePlanAgainstDecisions', () => {
  test('sendAIMessage に caller として plan-decision を渡す', async () => {
    await judgePlanAgainstDecisions(PLAN, DECISIONS);
    expect(callers).toEqual(['plan-decision']);
  });

  test('passes the reply through the parser', async () => {
    expect((await judgePlanAgainstDecisions(PLAN, DECISIONS)).result).toBe('consistent');
  });

  test('a failing call → indeterminate', async () => {
    respond = async () => {
      throw new Error('AI off');
    };
    expect((await judgePlanAgainstDecisions(PLAN, DECISIONS)).result).toBe('indeterminate');
  });

  test('a call that never returns is cut off → indeterminate', async () => {
    respond = () => new Promise(() => {});
    expect((await judgePlanAgainstDecisions(PLAN, DECISIONS, 20)).result).toBe('indeterminate');
  });
});
