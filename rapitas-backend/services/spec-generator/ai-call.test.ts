/**
 * ai-call.test
 *
 * Pins that askAi hands the model exactly what POST /ai/chat would have handed
 * it, and keeps the three failure kinds the generator routes answer differently:
 * rejected, empty and timeout.
 */
import { describe, expect, it, mock, setSystemTime } from 'bun:test';
import { askAi } from './ai-call';
import { aiRateLimiter } from '../../middleware/rate-limiter';

const input = { message: 'うた', systemPrompt: 'しじ', timeoutMs: 1_000 };
const allow = () => true;
const reply = (content: string) => mock(async () => ({ content, tokensUsed: 0 }));

describe('askAi', () => {
  it('passes the same options POST /ai/chat passes to sendAIMessage', async () => {
    const send = reply('こたえ');
    const result = await askAi(input, { send, allow });

    expect(result).toEqual({ kind: 'ok', text: 'こたえ' });
    expect(send.mock.calls).toEqual([
      [
        {
          provider: 'claude',
          model: undefined,
          messages: [{ role: 'user', content: 'うた' }],
          systemPrompt: 'しじ',
          timeoutMs: undefined,
        },
      ],
    ] as never);
  });

  it('reports an empty reply separately from a rejection', async () => {
    expect(await askAi(input, { send: reply(''), allow })).toEqual({ kind: 'empty' });
  });

  it('turns a provider error into rejected, even one named TimeoutError', async () => {
    for (const error of [new Error('down'), new DOMException('cli', 'TimeoutError')]) {
      const send = mock(async () => {
        throw error;
      });
      expect(await askAi(input, { send, allow })).toEqual({ kind: 'rejected' });
    }
  });

  it('throws TimeoutError when the model outlives the deadline', async () => {
    const send = mock(() => new Promise<never>(() => {}));
    const error = await askAi({ ...input, timeoutMs: 20 }, { send, allow }).catch((e) => e);

    expect(error).toBeInstanceOf(DOMException);
    expect((error as DOMException).name).toBe('TimeoutError');
  });

  it('does not call the model for a blank message', async () => {
    const send = reply('x');
    expect(await askAi({ ...input, message: '  \n ' }, { send, allow })).toEqual({
      kind: 'rejected',
    });
    expect(send).not.toHaveBeenCalled();
  });

  it('accepts exactly 100,000 characters and rejects one more', async () => {
    const limit = 'a'.repeat(100_000);
    for (const field of ['message', 'systemPrompt'] as const) {
      const send = reply('x');
      expect((await askAi({ ...input, [field]: limit }, { send, allow })).kind).toBe('ok');
      expect((await askAi({ ...input, [field]: `${limit}a` }, { send, allow })).kind).toBe(
        'rejected',
      );
      expect(send).toHaveBeenCalledTimes(1);
    }
  });

  it('shares the /ai/chat rate limit bucket for header-less local callers', async () => {
    const send = reply('x');
    // The window opens in the past, so it is already expired for later callers
    // once the real clock is back: the shared bucket is left unused.
    setSystemTime(new Date('2000-01-01T00:00:00Z'));
    try {
      for (let i = 0; i < 20; i++) aiRateLimiter({ headers: {} }, 'local');

      expect(await askAi(input, { send })).toEqual({ kind: 'rejected' });
      expect(send).not.toHaveBeenCalled();
    } finally {
      setSystemTime();
    }

    expect(aiRateLimiter({ headers: {} }, 'local')).toBe(true);
  });
});
