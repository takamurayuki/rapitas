/**
 * purpose-defect-judge.test
 *
 * Task 1622 AC3: the model's verdict on whether a growth fixes the task's own
 * purpose. A defect and a non-defect are read with their reason; a malformed
 * reply, a thrown error and a timeout are all unknown. The input is capped.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

const noop = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../../config/logger', () => ({ createLogger: () => noop, logger: noop }));

let reply: () => Promise<{ content: string }> = async () => ({ content: '' });
const sent: string[] = [];
const callers: Array<string | undefined> = [];
mock.module('../../../utils/ai-client', () => ({
  getDefaultProvider: async () => 'anthropic',
  getDefaultModel: async () => 'judge-model',
  sendAIMessage: async (opts: { messages: { content: string }[]; caller?: string }) => {
    sent.push(opts.messages[0].content);
    callers.push(opts.caller);
    return reply();
  },
}));

const { judgePurposeDefect, buildPurposeDefectMessage, PURPOSE_JUDGE_MAX_INPUT_CHARS } =
  await import('./purpose-defect-judge');

const input = {
  title: '強制終了の前に身元を確かめる',
  description:
    '分割元: #1\n\n## このタスクの範囲\n- 目的: 他人のプロセスを殺さない\n\n## 元のタスクの説明\n長い説明',
  goals: ['身元が確かでないプロセスを止めない'],
  addedFiles: ['rapitas-backend/services/x.ts'],
  originText: 'x.ts でも身元を確かめていない',
};

beforeEach(() => {
  sent.length = 0;
  callers.length = 0;
});

describe('judgePurposeDefect caller', () => {
  test('sendAIMessage に caller として plan-growth を渡す', async () => {
    reply = async () => ({ content: '{"verdict":"not_purpose_defect","reason":"r"}' });
    await judgePurposeDefect(input);
    expect(callers).toEqual(['plan-growth']);
  });
});

describe('judgePurposeDefect', () => {
  test('a purpose defect is read with its reason', async () => {
    reply = async () => ({
      content: '{"verdict":"purpose_defect","reason":"x.ts も身元を確かめずに止める"}',
    });
    expect(await judgePurposeDefect(input)).toEqual({
      verdict: 'purpose_defect',
      reason: 'x.ts も身元を確かめずに止める',
    });
  });

  test('a non-defect is read with its reason, also inside a code fence', async () => {
    reply = async () => ({
      content: '```json\n{"verdict":"not_purpose_defect","reason":"別の改善"}\n```',
    });
    expect(await judgePurposeDefect(input)).toEqual({
      verdict: 'not_purpose_defect',
      reason: '別の改善',
    });
  });

  test('malformed JSON, an unknown verdict or an empty reason is unknown', async () => {
    for (const content of [
      'はい、欠陥です',
      '{"verdict":"yes","reason":"r"}',
      '{"verdict":"purpose_defect","reason":""}',
    ]) {
      reply = async () => ({ content });
      expect((await judgePurposeDefect(input)).verdict).toBe('unknown');
    }
  });

  test('a thrown error is unknown', async () => {
    reply = async () => {
      throw new Error('provider down');
    };
    expect(await judgePurposeDefect(input)).toEqual({
      verdict: 'unknown',
      reason: 'provider down',
    });
  });

  test('a timeout is unknown', async () => {
    reply = () => new Promise((resolve) => setTimeout(() => resolve({ content: '{}' }), 500));
    const v = await judgePurposeDefect(input, 20);
    expect(v.verdict).toBe('unknown');
    expect(v.reason).toContain('timed out');
  });
});

describe('buildPurposeDefectMessage', () => {
  test('prefers the scope section and includes goals, files and the origin', () => {
    const m = buildPurposeDefectMessage(input);
    expect(m).toContain('他人のプロセスを殺さない');
    expect(m).not.toContain('長い説明');
    expect(m).toContain('身元が確かでないプロセスを止めない');
    expect(m).toContain('rapitas-backend/services/x.ts');
    expect(m).toContain('x.ts でも身元を確かめていない');
  });

  test('omits empty goals and falls back to the description head', () => {
    const m = buildPurposeDefectMessage({ ...input, goals: [], description: '説明だけ' });
    expect(m).not.toContain('# 目的');
    expect(m).toContain('説明だけ');
  });

  test('caps the message', () => {
    const m = buildPurposeDefectMessage({ ...input, description: 'あ'.repeat(20_000) });
    expect(m.length).toBeLessThanOrEqual(PURPOSE_JUDGE_MAX_INPUT_CHARS);
    expect(m).toContain('rapitas-backend/services/x.ts');
  });
});
