/**
 * theme-setup-repository.test
 *
 * Drives POST /themes/setup-from-claude-md of theme-setup-route.ts (the production entry, mounted
 * by themes.ts) and pins the optional private GitHub repository step and the folder cleanup. gh, git and the database are
 * replaced; the route, the repository module and the filesystem are real.
 */
import { describe, it, expect, mock, beforeEach, afterEach } from 'bun:test';
import { Elysia } from 'elysia';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { errorHandler } from '../../middleware/error-handler';

const mockThemeCreate = mock((_args: unknown) => Promise.resolve({ id: 7 }));
const mockThemeUpdate = mock((_args: unknown) => Promise.resolve({ id: 7 }));

mock.module('../../config/database', () => ({
  ensureDatabaseConnection: () => Promise.resolve(),
  prisma: {
    theme: { create: mockThemeCreate, update: mockThemeUpdate },
    category: {
      findUnique: () => Promise.resolve({ id: 1, name: '開発', mode: 'development' }),
      findFirst: () => Promise.resolve(null),
      count: () => Promise.resolve(1),
    },
  },
}));

// NOTE: The spreads keep every other export; a missing one stops the whole file at load time.
const realChildProcess = { ...(await import('child_process')) };
mock.module('child_process', () => ({ ...realChildProcess, execSync: () => Buffer.from('') }));

/** Errors to raise, keyed by the gh subcommand or the git subcommand. */
let failures: Record<string, string> = {};
let ghAvailable = true;
let ghAuthenticated = true;
const NOT_FOUND = "GraphQL: Could not resolve to a Repository with the name 'me/demo-app'.";

const mockGh = mock(async (args: string[], _cwd?: string, _opts?: unknown): Promise<string> => {
  const key = `${args[0]} ${args[1]}`;
  if (failures[key]) throw new Error(failures[key]);
  return '';
});
const mockGit = mock(async (args: string[], _cwd?: string, _opts?: unknown): Promise<string> => {
  if (failures[args[0]!]) throw new Error(failures[args[0]!]);
  return args[0] === 'remote' ? 'https://github.com/Me/demo-app.git' : '';
});

const realGh = { ...(await import('../../services/github/gh-client')) };
mock.module('../../services/github/gh-client', () => ({
  ...realGh,
  runGhCommand: mockGh,
  isGhAvailable: async () => ghAvailable,
  isAuthenticated: async () => ghAuthenticated,
}));
const realGit = { ...(await import('../../services/github/git-exec')) };
mock.module('../../services/github/git-exec', () => ({ ...realGit, runGitCommand: mockGit }));

mock.module('../../services/organization/scaffold-check-runner', () => ({
  runScaffoldCheck: () => Promise.resolve({ version: 1, status: 'passed', startedAt: 1 }),
}));
mock.module('../../services/scheduling/requirement-intake-theme-trigger', () => ({
  runRequirementIntakeForTheme: () => Promise.resolve(null),
  launchRequirementIntakeForTheme: () => {},
}));

const { themesRoutes } = await import('./themes');
const app = new Elysia().use(errorHandler).use(themesRoutes);

const URL_CREATED = 'https://github.com/me/demo-app';
let root: string;
let base: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'theme-repo-'));
  // NOTE: Two levels down so that a cleanup bug aimed at the parent stays inside the temp root.
  base = path.join(root, 'outer dir', 'base');
  fs.mkdirSync(base, { recursive: true });
  failures = { 'repo view': NOT_FOUND };
  ghAvailable = true;
  ghAuthenticated = true;
  mockGh.mockClear();
  mockGit.mockClear();
  mockThemeCreate.mockReset();
  mockThemeCreate.mockImplementation(() => Promise.resolve({ id: 7 }));
  mockThemeUpdate.mockReset();
  mockThemeUpdate.mockImplementation(() => Promise.resolve({ id: 7 }));
});

afterEach(() => {
  // Scene-independent rule: never public, never forced, never deleted.
  for (const [args] of mockGh.mock.calls) {
    expect(args).not.toContain('--public');
    expect(args[1]).not.toBe('delete');
    if (args[1] === 'create') expect(args).toContain('--private');
  }
  for (const [args] of mockGit.mock.calls) {
    expect(args).not.toContain('--force');
    expect(args).not.toContain('-f');
  }
  fs.rmSync(root, { recursive: true, force: true });
});

interface Reply {
  success: boolean;
  theme: { id: number; repositoryUrl?: string };
  repository?: { status: string; code?: string; url?: string; reason?: string; detail?: string };
}

function post(extra: Record<string, unknown> = {}) {
  return app.handle(
    new Request('http://localhost/themes/setup-from-claude-md', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        appName: 'demo-app',
        claudeMd: '# demo',
        basePath: base,
        categoryId: 1,
        ...extra,
      }),
    }),
  );
}

/** Posts with the repository option and asserts the theme creation itself succeeded. */
async function create(extra: Record<string, unknown> = {}): Promise<Reply> {
  const res = await post({ createRepository: true, ...extra });
  if (res.status !== 200) throw new Error(`status ${res.status}: ${await res.text()}`);
  const reply = (await res.json()) as Reply;
  expect(reply.success).toBe(true);
  expect(mockThemeCreate).toHaveBeenCalledTimes(1);
  return reply;
}

const ghCall = (sub: string) => mockGh.mock.calls.filter(([a]) => a[1] === sub);
const pushCalls = () => mockGit.mock.calls.filter(([a]) => a[0] === 'push');

describe('theme-setup-route.ts POST /themes/setup-from-claude-md — 非公開リポジトリ', () => {
  it('選ばなければ gh も push も呼ばない', async () => {
    for (const extra of [{}, { createRepository: false }]) {
      const res = await post({ ...extra, appName: `demo-${Object.keys(extra).length}` });
      const reply = (await res.json()) as Reply;
      expect(res.status).toBe(200);
      expect(reply.repository).toBeUndefined();
    }
    expect(mockGh).not.toHaveBeenCalled();
    expect(mockGit).not.toHaveBeenCalled();
    expect(mockThemeUpdate).not.toHaveBeenCalled();
  });

  it('非公開で作り develop を push して URL を保存する', async () => {
    const reply = await create();

    const project = path.join(base, 'demo-app');
    expect(ghCall('create')[0]![0]).toEqual([
      'repo',
      'create',
      'demo-app',
      '--private',
      `--source=${project}`,
      '--remote=origin',
    ]);
    expect(pushCalls()).toHaveLength(1);
    expect(pushCalls()[0]![0]).toEqual(['push', '-u', 'origin', 'develop']);
    expect(pushCalls()[0]![1]).toBe(project);
    expect(mockThemeUpdate).toHaveBeenCalledWith({
      where: { id: 7 },
      data: { repositoryUrl: URL_CREATED },
    });
    expect(reply.repository).toEqual({ status: 'created', url: URL_CREATED });
    expect(reply.theme.repositoryUrl).toBe(URL_CREATED);
  });

  it('同名があれば作成も push もせず理由を返す', async () => {
    failures = {};

    const reply = await create();

    expect(ghCall('create')).toHaveLength(0);
    expect(pushCalls()).toHaveLength(0);
    expect(mockThemeUpdate).not.toHaveBeenCalled();
    expect(reply.repository).toEqual({
      status: 'exists',
      code: 'name_exists',
      reason: '同じ名前のリポジトリがあるため作らなかった',
    });
    expect(fs.existsSync(path.join(base, 'demo-app'))).toBe(true);
  });

  it('作成時の同名エラーも同名として扱う', async () => {
    failures['repo create'] = 'GraphQL: Name already exists on this account (createRepository)';

    const reply = await create();

    expect(reply.repository?.status).toBe('exists');
    expect(pushCalls()).toHaveLength(0);
    expect(mockThemeUpdate).not.toHaveBeenCalled();
  });

  it('作成コマンドの失敗ではテーマを残し URL を入れない', async () => {
    failures['repo create'] = 'name is too long';

    const reply = await create();

    expect(reply.repository).toMatchObject({ status: 'failed', code: 'create_failed' });
    expect(reply.repository?.reason).toBeTruthy();
    expect(reply.repository?.detail).toContain('name is too long');
    expect(pushCalls()).toHaveLength(0);
    expect(mockThemeUpdate).not.toHaveBeenCalled();
    expect(reply.theme.repositoryUrl).toBeUndefined();
  });

  it('gh が無いと未ログインは理由を返す', async () => {
    ghAvailable = false;
    const missing = await create();
    expect(missing.repository).toMatchObject({ status: 'failed', code: 'gh_unavailable' });
    expect(missing.repository?.reason).toBeTruthy();

    ghAvailable = true;
    ghAuthenticated = false;
    mockThemeCreate.mockClear();
    const anonymous = await create({ appName: 'second-app' });
    expect(anonymous.repository).toMatchObject({ status: 'failed', code: 'gh_unauthenticated' });
    expect(mockGh).not.toHaveBeenCalled();
    expect(mockThemeUpdate).not.toHaveBeenCalled();
  });

  it('確認できないときは作成しない', async () => {
    failures['repo view'] = 'error connecting: Could not resolve host: api.github.com';

    const reply = await create();

    expect(reply.repository).toMatchObject({ status: 'failed', code: 'lookup_failed' });
    expect(ghCall('create')).toHaveLength(0);
    expect(pushCalls()).toHaveLength(0);
  });

  it('使えない名前は作らず理由を返す', async () => {
    for (const appName of ['読書メモ', 'ＡＢＣ１２３']) {
      mockThemeCreate.mockClear();
      const reply = await create({ appName });
      expect(reply.repository).toMatchObject({ status: 'failed', code: 'invalid_name' });
      expect(reply.repository?.reason).toBeTruthy();
    }
    expect(mockGh).not.toHaveBeenCalled();
    expect(mockGit).not.toHaveBeenCalled();
  });

  it('push の失敗では削除せず残った可能性を返す', async () => {
    failures.push = 'fatal: unable to access';

    const reply = await create();

    expect(reply.repository).toMatchObject({ status: 'leftover', code: 'push_failed' });
    expect(reply.repository?.reason).toContain('リポジトリが残っている可能性があります');
    expect(ghCall('delete')).toHaveLength(0);
    expect(mockThemeUpdate).not.toHaveBeenCalled();
    expect(reply.theme.repositoryUrl).toBeUndefined();
  });

  it('URL の保存失敗でも残った可能性を返す', async () => {
    mockThemeUpdate.mockImplementation(() => Promise.reject(new Error('db locked')));

    const reply = await create();

    expect(reply.repository).toMatchObject({ status: 'leftover', code: 'url_save_failed' });
    expect(reply.repository?.reason).toContain('リポジトリが残っている可能性があります');
    expect(reply.theme.repositoryUrl).toBeUndefined();
  });

  it('エラー文の認証情報を伏せる', async () => {
    const secrets = [
      `ghp_${'a'.repeat(10)}`,
      `gho_${'b'.repeat(10)}`,
      `github_pat_${'c'.repeat(10)}`,
      'plainusertoken',
      'urlpassword',
    ];
    failures.push = `${secrets[0]} ${secrets[1]} ${secrets[2]} https://${secrets[3]}@github.com/x https://u:${secrets[4]}@github.com/x ${'z'.repeat(600)}`;

    const reply = await create();

    for (const secret of secrets) expect(JSON.stringify(reply)).not.toContain(secret);
    expect(reply.repository!.detail!.length).toBeLessThanOrEqual(300);
  });
});

describe('theme-setup-route.ts の catch — 失敗時の後始末', () => {
  it('テーマ作成の失敗では今回のフォルダだけを削除する', async () => {
    mockThemeCreate.mockImplementation(() => Promise.reject(new Error('db down')));

    const kept = path.join(base, 'older-app', 'keep.txt');
    fs.mkdirSync(path.dirname(kept));
    fs.writeFileSync(kept, 'keep');

    const res = await post({ createRepository: true });
    // The catch also runs when the folder was there before the call.
    const rejected = await post({ createRepository: true, appName: 'older-app' });

    expect(res.status).not.toBe(200);
    expect(rejected.status).not.toBe(200);
    expect(fs.existsSync(path.join(base, 'demo-app'))).toBe(false);
    expect(fs.readFileSync(kept, 'utf8')).toBe('keep');
    expect(mockGh).not.toHaveBeenCalled();
  });

  it('既存フォルダは中身ごと残す', async () => {
    const kept = path.join(base, 'demo-app', 'keep.txt');
    fs.mkdirSync(path.dirname(kept));
    fs.writeFileSync(kept, 'keep');

    const res = await post({ createRepository: true });

    expect(res.status).not.toBe(200);
    expect(fs.readFileSync(kept, 'utf8')).toBe('keep');
    expect(mockGh).not.toHaveBeenCalled();
  });

  it('親を指す名前や記号だけの名前では何も削除しない', async () => {
    const sibling = path.join(root, 'outer dir', 'sibling.txt');
    const inside = path.join(base, 'inside.txt');
    fs.writeFileSync(sibling, 's');
    fs.writeFileSync(inside, 'i');

    for (const appName of ['..', '???', '?.']) {
      const res = await post({ appName });
      expect(res.status).not.toBe(200);
      expect(fs.existsSync(sibling)).toBe(true);
      expect(fs.existsSync(inside)).toBe(true);
    }
    expect(mockThemeCreate).not.toHaveBeenCalled();
  });
});
