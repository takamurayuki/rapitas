/**
 * setup-theme-service.test
 *
 * Pins what the Next.js route setup-theme did: check the two required fields,
 * relay ten fields to /themes/setup-from-claude-md and shape its failures.
 */
import { afterEach, describe, expect, it, mock, spyOn } from 'bun:test';
import { setupTheme } from './setup-theme-service';

const forwarded = {
  appName: 'アプリX',
  claudeMd: '# CLAUDE.md',
  requirements: 'req',
  design: 'des',
  adr: 'adr',
  scaffold: [{ path: 'package.json', content: '{}' }],
  agentFilePath: 'AGENTS.md',
  basePath: 'D:/work',
  description: 'タグ',
  categoryId: 3,
};
const fallback = 'テーマの作成に失敗しました';

const backend = (data: unknown, status = 200) =>
  mock(async (_url: string, _init: RequestInit) => Response.json(data, { status }));
const failing = (error: unknown) =>
  mock(async (_url: string, _init: RequestInit): Promise<Response> => {
    throw error;
  });
const run = (input: unknown, fetch: ReturnType<typeof backend>) =>
  setupTheme(typeof input === 'string' ? input : JSON.stringify(input), { fetch });

const originalPort = process.env.PORT;
afterEach(() => {
  if (originalPort === undefined) delete process.env.PORT;
  else process.env.PORT = originalPort;
});

describe('setupTheme', () => {
  it.each([
    [{ claudeMd: '# x' }],
    [{ appName: 'a' }],
    [{ appName: '', claudeMd: '# x' }],
    [{ appName: 'a', claudeMd: '' }],
  ])('answers 400 without relaying %p', async (input) => {
    const fetch = backend({ success: true });

    const result = await run(input, fetch);

    expect(result).toEqual({
      status: 400,
      body: { success: false, error: 'アプリ名とCLAUDE.mdの内容は必須です' },
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('relays the ten fields with a 30 second deadline', async () => {
    process.env.PORT = '4567';
    const timeout = spyOn(AbortSignal, 'timeout');
    const fetch = backend({ success: true });

    await run({ ...forwarded, unknownField: 'dropped' }, fetch);

    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe('http://127.0.0.1:4567/themes/setup-from-claude-md');
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({ 'Content-Type': 'application/json' });
    expect(init.body).toBe(JSON.stringify(forwarded));
    expect(timeout).toHaveBeenCalledWith(30_000);
    expect(init.signal).toBe(timeout.mock.results[0]?.value);
    timeout.mockRestore();
  });

  it('選んだときだけ上限を延ばす', async () => {
    const timeout = spyOn(AbortSignal, 'timeout');
    const off = backend({ success: true });
    await run({ ...forwarded, createRepository: false }, off);
    expect(off.mock.calls[0]![1].body).toBe(JSON.stringify(forwarded));
    expect(timeout).toHaveBeenLastCalledWith(30_000);

    const on = backend({ success: true });
    await run({ ...forwarded, createRepository: true }, on);
    const init = on.mock.calls[0]![1] as RequestInit & { timeout?: boolean };
    expect(init.body).toBe(JSON.stringify({ ...forwarded, createRepository: true }));
    expect(timeout).toHaveBeenLastCalledWith(630_000);
    // Bun's own fetch deadline (about 5 minutes) would fire before the signal does.
    expect(init.timeout).toBe(false);
    timeout.mockRestore();
  });

  it('returns the backend body unchanged on success', async () => {
    const data = { success: true, projectPath: 'D:/work/x', theme: { id: 9 } };

    expect(await run(forwarded, backend(data, 201))).toEqual({ status: 200, body: data });
  });

  it('keeps the status, message and string code of a failure', async () => {
    const result = await run(
      forwarded,
      backend({ message: '分類が必要です', code: 'category_required' }, 400),
    );

    expect(result).toEqual({
      status: 400,
      body: { success: false, error: '分類が必要です', code: 'category_required' },
    });
  });

  it('uses the generic message and drops a non-string code', async () => {
    const result = await run(forwarded, backend({ error: 'x', code: 42 }, 409));

    expect(result).toEqual({ status: 409, body: { success: false, error: fallback } });
  });

  it.each([
    ['the relay times out', new DOMException('timed out', 'TimeoutError'), 'timed out'],
    ['a non-Error is thrown', 'boom', fallback],
  ])('answers 500 when %s', async (_case, thrown, error) => {
    const result = await run(forwarded, failing(thrown));

    expect(result).toEqual({ status: 500, body: { success: false, error } });
  });

  it('answers 500 when the backend reply is not JSON', async () => {
    const fetch = mock(async (_url: string, _init: RequestInit) => new Response('<html>'));

    const result = await run(forwarded, fetch);

    expect(result.status).toBe(500);
    expect(result.body).toMatchObject({ success: false });
  });

  it.each([['{broken'], ['null'], ['']])('answers 500 for the body %p', async (raw) => {
    const fetch = backend({ success: true });

    const result = await run(raw, fetch);

    expect(result.status).toBe(500);
    expect(result.body).toMatchObject({ success: false });
    expect(fetch).not.toHaveBeenCalled();
  });
});
