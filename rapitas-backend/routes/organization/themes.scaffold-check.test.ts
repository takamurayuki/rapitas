/**
 * themes.scaffold-check.test
 *
 * Drives POST /themes/setup-from-claude-md (the production entry) and pins that the
 * install/check run is started, that a throwing or never-finishing check cannot break or delay
 * the response, and that the `running` record is on disk when the response returns.
 * Only the check function (runScaffoldCheck) is replaced; the launcher and the handler are real.
 */
import { describe, it, expect, mock, beforeEach, afterEach } from 'bun:test';
import { Elysia } from 'elysia';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { errorHandler } from '../../middleware/error-handler';
import type { ScaffoldCheckRecord } from '../../services/organization/scaffold-check-record';

const mockThemeCreate = mock(() => Promise.resolve({ id: 7 }));
const mockCategoryFindUnique = mock(() =>
  Promise.resolve({ id: 1, name: '開発', mode: 'development' }),
);

mock.module('../../config/database', () => ({
  ensureDatabaseConnection: () => Promise.resolve(),
  prisma: {
    theme: { create: mockThemeCreate },
    category: {
      findUnique: mockCategoryFindUnique,
      findFirst: () => Promise.resolve(null),
      count: () => Promise.resolve(1),
    },
  },
}));

// NOTE: git is replaced here. The handler's git init/commit is not what this file pins, and on CI
// (Linux runner, shared process.env across files in one gate run) the real commit made the POST
// answer 400 before the check was ever launched. The spread keeps every other child_process export.
const realChildProcess = await import('child_process');
mock.module('child_process', () => ({
  ...realChildProcess,
  execSync: () => Buffer.from(''),
}));

const mockRunCheck = mock(
  (_projectPath: string): Promise<ScaffoldCheckRecord> => Promise.resolve(undefined as never),
);
mock.module('../../services/organization/scaffold-check-runner', () => ({
  runScaffoldCheck: mockRunCheck,
}));

const mockLaunchIntake = mock((_themeId: number) => {});
mock.module('../../services/scheduling/requirement-intake-theme-trigger', () => ({
  runRequirementIntakeForTheme: () => Promise.resolve(null),
  launchRequirementIntakeForTheme: mockLaunchIntake,
}));

const { themesRoutes } = await import('./themes');
const app = new Elysia().use(errorHandler).use(themesRoutes);

let base: string;
const GIT_ENV = {
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.com',
};
const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'themes-scaffold-'));
  for (const [k, v] of Object.entries(GIT_ENV)) {
    savedEnv[k] = process.env[k];
    process.env[k] = v;
  }
  mockThemeCreate.mockClear();
  mockRunCheck.mockReset();
});
afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(base, { recursive: true, force: true });
});

function post() {
  return app.handle(
    new Request('http://localhost/themes/setup-from-claude-md', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        appName: 'demo-app',
        claudeMd: '# demo',
        basePath: base,
        categoryId: 1,
      }),
    }),
  );
}

/** Fails with the response body, so a non-200 names its cause instead of only the status. */
async function expectOk(res: Response) {
  if (res.status !== 200) throw new Error(`status ${res.status}: ${await res.text()}`);
}

const recordPath = () => path.join(base, 'demo-app', '.git', 'rapitas', 'scaffold-check.json');

describe('POST /themes/setup-from-claude-md — 雛形の検査', () => {
  it('setup-from-claude-md は検査を projectPath で呼ぶ', async () => {
    mockRunCheck.mockResolvedValue({ version: 1, status: 'passed', startedAt: 1, steps: [] });
    const res = await post();
    await expectOk(res);
    expect(mockRunCheck).toHaveBeenCalledTimes(1);
    expect(mockRunCheck.mock.calls[0][0]).toBe(path.join(base, 'demo-app'));
    expect(mockLaunchIntake).toHaveBeenLastCalledWith(7);
  });

  it('検査が例外を投げてもテーマ作成は成功を返す', async () => {
    mockRunCheck.mockRejectedValue(new Error('boom'));
    const res = await post();
    const json = (await res.json()) as { success: boolean };
    await expectOk(res);
    expect(json.success).toBe(true);
    expect(mockThemeCreate).toHaveBeenCalledTimes(1);
  });

  it('検査が同期的に例外を投げても成功を返す', async () => {
    mockRunCheck.mockImplementation(() => {
      throw new Error('sync boom');
    });
    const res = await post();
    await expectOk(res);
  });

  it('検査が終わらなくても入口は応答を返し running の記録が残る', async () => {
    mockRunCheck.mockImplementation(() => new Promise<ScaffoldCheckRecord>(() => {}));
    const res = await post();
    await expectOk(res);
    const rec = JSON.parse(fs.readFileSync(recordPath(), 'utf8')) as ScaffoldCheckRecord;
    expect(rec.status).toBe('running');
  });

  it('検査が完了すると最終結果で記録が上書きされる', async () => {
    mockRunCheck.mockResolvedValue({
      version: 1,
      status: 'failed',
      startedAt: 1,
      reason: 'lint: 終了コード 1',
      steps: [],
    });
    await post();
    await new Promise((r) => setTimeout(r, 50));
    const rec = JSON.parse(fs.readFileSync(recordPath(), 'utf8')) as ScaffoldCheckRecord;
    expect(rec.status).toBe('failed');
  });

  it('launchScaffoldCheck は running を書いてから検査を非待機で開始する', async () => {
    let seenAtStart: string | undefined;
    mockRunCheck.mockImplementation(async () => {
      seenAtStart = (JSON.parse(fs.readFileSync(recordPath(), 'utf8')) as ScaffoldCheckRecord)
        .status;
      return { version: 1, status: 'passed', startedAt: 1, steps: [] };
    });
    await post();
    await new Promise((r) => setTimeout(r, 50));
    expect(seenAtStart).toBe('running');
  });
});
