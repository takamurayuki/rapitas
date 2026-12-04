/**
 * init-model-capture.test
 *
 * The stream-json `system/init` line is the only place the CLI says which model
 * an alias reached; this pins how it is pulled out of stdout chunks.
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';

const warn = mock((_fields: unknown, _message?: string) => {});
const logger = { info: () => {}, error: () => {}, warn, debug: () => {} };
mock.module('../../../config/logger', () => ({ createLogger: () => logger, logger }));

let writeFails = false;
const appendEvent = mock(async (_event: { payload: unknown; correlationId?: string }) => {
  if (writeFails) throw new Error('db down');
  return { id: 1 };
});
mock.module('../../memory/timeline', () => ({
  appendEvent,
  queryEvents: async () => ({ events: [], total: 0, limit: 50, offset: 0 }),
}));

const { createInitModelCapture } = await import('./init-model-capture');

const init = (model?: string) =>
  `${JSON.stringify({ type: 'system', subtype: 'init', session_id: 's', ...(model ? { model } : {}) })}\n`;
const settle = () => new Promise((r) => setTimeout(r, 20));
const saved = () => appendEvent.mock.calls.map((c) => c[0].payload);

beforeEach(() => {
  writeFails = false;
  appendEvent.mockClear();
  warn.mockClear();
});

describe('createInitModelCapture', () => {
  test('分割された chunk と先行する他の行を越えて init の model を保存する', async () => {
    const capture = createInitModelCapture('sonnet');
    const line = init('claude-sonnet-5-5');
    capture('not json\n{"type":"system","subtype":"hook_started"}\n');
    capture(line.slice(0, 25));
    capture(line.slice(25));
    await settle();
    expect(saved()).toEqual([{ alias: 'sonnet', model: 'claude-sonnet-5-5' }]);
  });

  test('最初の init だけを処理する', async () => {
    const capture = createInitModelCapture('opus');
    capture(init('claude-opus-5-5') + init('claude-opus-9-9'));
    capture(init('claude-opus-9-9'));
    await settle();
    expect(saved()).toEqual([{ alias: 'opus', model: 'claude-opus-5-5' }]);
  });

  test.each(['claude-sonnet-5-5', undefined, 'gpt-6-astra'])(
    '別名でない指定 %p では保存しない',
    async (requested) => {
      createInitModelCapture(requested)(init('claude-sonnet-5-5'));
      await settle();
      expect(appendEvent).not.toHaveBeenCalled();
    },
  );

  test('init に model が無ければ保存せず警告する', async () => {
    createInitModelCapture('sonnet')(init());
    await settle();
    expect(appendEvent).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalled();
  });

  test('改行の来ない巨大な出力は打ち切り、以後は無視する', async () => {
    const capture = createInitModelCapture('sonnet');
    capture('x'.repeat(1_000_001));
    capture(`\n${init('claude-sonnet-5-5')}`);
    await settle();
    expect(appendEvent).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalled();
  });

  test('保存に失敗しても例外を出さない', async () => {
    writeFails = true;
    expect(() => createInitModelCapture('sonnet')(init('claude-sonnet-5-5'))).not.toThrow();
    await settle();
    expect(warn).toHaveBeenCalled();
  });
});
