/**
 * ask-rapi-handler.test
 *
 * Task 1605: input validation, 404s, the response shape, and the fall back to
 * question.md (`unavailable`) when the service fails. The service is replaced
 * so no database is opened.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

const noop = () => {};
const logger = { info: noop, warn: noop, error: noop, debug: noop, fatal: noop };
mock.module('../../../../config/logger', () => ({ createLogger: () => logger, logger }));

type Res = Record<string, unknown>;
let startResult: { response: Res; settled: Promise<void> } | null = null;
let getResult: Res | null = null;
let fail = false;
const startAsk = mock(async (_t: number, _q: string) => {
  if (fail) throw Error('db down');
  return startResult;
});
const getAsk = mock(async (_t: number, _a: string) => {
  if (fail) throw Error('db down');
  return getResult;
});
mock.module('../../../../services/supervision/ask-rapi/ask-rapi-service', () => ({
  startAsk,
  getAsk,
}));

const { handleAskRapi, handleAskRapiStatus, MAX_QUESTION_CHARS } =
  await import('./ask-rapi-handler');

const ASK_ID = '0b9a6f3e-1c2d-4e5f-8a9b-0c1d2e3f4a5b';
const pending = {
  askId: ASK_ID,
  status: 'pending',
  pollUrl: `/workflow/tasks/5/ask-rapi/${ASK_ID}`,
  fallback: 'question_md',
};
const ctx = (taskId: string, body?: unknown, askId?: string) => ({
  params: { taskId, ...(askId !== undefined ? { askId } : {}) },
  body,
  set: {} as { status?: number | string },
});

beforeEach(() => {
  fail = false;
  startResult = { response: pending, settled: Promise.resolve() };
  getResult = pending;
  startAsk.mockClear();
  getAsk.mockClear();
});

describe('POST /tasks/:taskId/ask-rapi', () => {
  test('returns the pending response with its poll URL', async () => {
    const c = ctx('5', { question: '質問' });
    expect(await handleAskRapi(c)).toEqual(pending);
    expect(c.set.status).toBeUndefined();
    expect(startAsk.mock.calls[0].slice(0, 2)).toEqual([5, '質問']);
  });

  test.each([
    ['a taskId that is not a number', ctx('abc', { question: 'q' })],
    ['no question', ctx('5', {})],
    ['an empty question', ctx('5', { question: '   ' })],
    [
      'a question longer than the limit',
      ctx('5', { question: 'x'.repeat(MAX_QUESTION_CHARS + 1) }),
    ],
  ])('400 for %s, the service never called', async (_n, c) => {
    const res = await handleAskRapi(c);
    expect(c.set.status).toBe(400);
    expect(res).toHaveProperty('error');
    expect(startAsk).toHaveBeenCalledTimes(0);
  });

  test('a question of exactly the limit is accepted', async () => {
    const c = ctx('5', { question: 'x'.repeat(MAX_QUESTION_CHARS) });
    await handleAskRapi(c);
    expect(c.set.status).toBeUndefined();
  });

  test('404 when the task does not exist', async () => {
    startResult = null;
    const c = ctx('5', { question: 'q' });
    await handleAskRapi(c);
    expect(c.set.status).toBe(404);
  });

  test('a failing service falls back to question.md with 200', async () => {
    fail = true;
    const c = ctx('5', { question: 'q' });
    expect(await handleAskRapi(c)).toMatchObject({
      status: 'unavailable',
      fallback: 'question_md',
    });
    expect(c.set.status).toBeUndefined();
  });
});

describe('GET /tasks/:taskId/ask-rapi/:askId', () => {
  test('returns the answered response', async () => {
    getResult = {
      ...pending,
      status: 'answered',
      fallback: 'continue',
      answer: { selections: [{ questionId: 'Q1', selectedKey: 'A' }], text: 'A' },
    };
    const res = await handleAskRapiStatus(ctx('5', undefined, ASK_ID));
    expect(res).toMatchObject({ status: 'answered', fallback: 'continue' });
    expect(getAsk.mock.calls[0].slice(0, 2)).toEqual([5, ASK_ID]);
  });

  test('404 for an ask of another task or an unknown ask', async () => {
    getResult = null;
    const c = ctx('6', undefined, ASK_ID);
    await handleAskRapiStatus(c);
    expect(c.set.status).toBe(404);
  });

  test('400 for a malformed askId', async () => {
    const c = ctx('5', undefined, '../x');
    await handleAskRapiStatus(c);
    expect(c.set.status).toBe(400);
    expect(getAsk).toHaveBeenCalledTimes(0);
  });

  test('a failing read falls back to question.md', async () => {
    fail = true;
    expect(await handleAskRapiStatus(ctx('5', undefined, ASK_ID))).toMatchObject({
      status: 'unavailable',
      fallback: 'question_md',
    });
  });
});
