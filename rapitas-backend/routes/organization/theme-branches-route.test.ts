/**
 * theme-branches-route test
 *
 * Pins the current behavior of `GET /branches` after it moved out of themes.ts.
 * git is never spawned: `execFileSync` is replaced.
 */
import { afterAll, describe, expect, mock, test } from 'bun:test';
import * as realChildProcess from 'child_process';

const execFileSync = mock((_file: string, _args: string[]) =>
  [
    'a1\trefs/heads/zeta',
    'a2\trefs/heads/master',
    'a3\trefs/heads/feature/x',
    'a4\trefs/heads/main',
    'a5\trefs/heads/develop',
    '',
  ].join('\n'),
);
// Copied before mocking: mock.module rewrites the live namespace bindings.
const originalChildProcess = { ...realChildProcess };
mock.module('child_process', () => ({ ...originalChildProcess, execFileSync }));
mock.module('../../config/database', () => ({ prisma: {} }));
afterAll(() => {
  mock.module('child_process', () => originalChildProcess);
});

const { themeBranchesRoute } = await import('./theme-branches-route');
const { themesRoutes } = await import('./themes');

const get = (query: string) =>
  themeBranchesRoute.handle(new Request(`http://localhost/branches${query}`));

describe('themeBranchesRoute GET /branches', () => {
  test('develop, main, master come first, then the rest alphabetically', async () => {
    const url = 'https://github.com/owner/repo.git';
    const res = await get(`?repositoryUrl=${encodeURIComponent(url)}`);

    expect(await res.json()).toEqual({
      success: true,
      branches: ['develop', 'main', 'master', 'feature/x', 'zeta'],
      count: 5,
    });
    expect(execFileSync.mock.calls[0]?.[1]).toEqual(['ls-remote', '--heads', url]);
  });

  test('a URL with a shell metacharacter is rejected before git runs', async () => {
    execFileSync.mockClear();
    const res = await get(`?repositoryUrl=${encodeURIComponent('https://example.com/a/b;rm')}`);

    expect(res.ok).toBe(false);
    expect(await res.text()).toContain('無効なリポジトリURLです');
    expect(execFileSync).not.toHaveBeenCalled();
  });

  test('no heads in the remote gives an empty list', async () => {
    execFileSync.mockImplementationOnce(() => '');
    const res = await get(`?repositoryUrl=${encodeURIComponent('https://github.com/owner/empty')}`);

    expect(await res.json()).toEqual({ success: true, branches: [], count: 0 });
  });

  test('themes.ts serves it at /themes/branches and requires repositoryUrl', async () => {
    const res = await themesRoutes.handle(new Request('http://localhost/themes/branches'));

    expect(res.ok).toBe(false);
    expect(await res.text()).toContain('repositoryUrl パラメータが必要です');
  });
});
