/**
 * screen-result-image.routes テスト
 *
 * The handler of GET /workflow/tasks/:taskId/screen-result/:name (#1977): status codes and headers
 * for scenes A1-A5, entered through the route's own handler (no server is started).
 */
import { describe, test, expect, mock } from 'bun:test';
import { readFileSync } from 'node:fs';
import { PNG_SIGNATURE } from '../../services/workflow/screen-mock/screen-mock-result-image';
import { serveResultImage } from './screen-result-image.routes';
import type { ResultImageIo } from '../../services/workflow/screen-mock/screen-mock-result-image';
import routes from './screen-result-image.routes';

const makeIo = (size = 3): ResultImageIo & { readFile: ReturnType<typeof mock> } => {
  const info = { isFile: () => true, isSymbolicLink: () => false, size, dev: 1n, ino: 1n };
  const readFile = mock(async () => Buffer.concat([PNG_SIGNATURE, Buffer.from([1, 2, 3])]));
  return {
    worktreeOf: async () => '/wt',
    stat: async () => info,
    readFile,
    realpath: async (f: string) => f,
    open: async () => ({
      stat: async () => info,
      read: async () => readFile(),
      close: async () => {},
    }),
  } as never;
};
const setter = () => ({
  status: 200 as number | string | undefined,
  headers: {} as Record<string, string | number>,
});

describe('serveResultImage', () => {
  test('route handler serves result.png through readResultImage', async () => {
    const set = setter();
    const res = await serveResultImage({ taskId: '5', name: 'result' }, set, makeIo());
    expect(res).toBeInstanceOf(Response);
    const r = res as Response;
    expect(r.status).toBe(200);
    expect(r.headers.get('Content-Type')).toBe('image/png');
    expect(r.headers.get('Cache-Control')).toBe('no-store');
    expect(Array.from(new Uint8Array(await r.arrayBuffer()))).toEqual([...PNG_SIGNATURE, 1, 2, 3]);
  });

  test('400 for a bad name before anything is read', async () => {
    const io = makeIo();
    const set = setter();
    await serveResultImage({ taskId: '5', name: '../x' }, set, io);
    expect(set.status).toBe(400);
    expect(io.readFile).not.toHaveBeenCalled();
  });

  test('404 for a task id that is not a row id', async () => {
    const set = setter();
    await serveResultImage({ taskId: '5abc', name: 'result' }, set, makeIo());
    expect(set.status).toBe(404);
  });

  test('413 over 5MB and no body', async () => {
    const set = setter();
    const res = await serveResultImage(
      { taskId: '5', name: 'result' },
      set,
      makeIo(5 * 1024 * 1024 + 1),
    );
    expect(set.status).toBe(413);
    expect(res).not.toBeInstanceOf(Response);
  });

  test('415 and no body when the file is not a PNG', async () => {
    const set = setter();
    const io = makeIo();
    io.readFile.mockImplementation(async () => Buffer.from('<html>secret</html>'));
    const res = await serveResultImage({ taskId: '5', name: 'result' }, set, io);
    expect(set.status).toBe(415);
    expect(res).not.toBeInstanceOf(Response);
  });

  test('404 when the file is missing', async () => {
    const set = setter();
    const io = {
      ...makeIo(),
      stat: async () => {
        throw new Error('ENOENT');
      },
    } as never;
    await serveResultImage({ taskId: '5', name: 'result-dark' }, set, io);
    expect(set.status).toBe(404);
  });

  test('the route plugin registers the GET path', () => {
    const paths = (routes as unknown as { routes: { method: string; path: string }[] }).routes;
    expect(paths.some((r) => r.method === 'GET' && r.path.includes('/screen-result/:name'))).toBe(
      true,
    );
  });

  test('the route is registered in the workflow barrel', () => {
    const index = readFileSync(new URL('./index.ts', import.meta.url), 'utf-8');
    expect(index).toContain('.use(screenResultImageRoute)');
  });
});
