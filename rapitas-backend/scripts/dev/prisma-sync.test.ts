/**
 * prisma-sync.test.ts
 *
 * Unit tests for normalizeExitCode() and resolveDbProvider() in prisma-sync.ts.
 * Covers exit-code normalization edge cases (normal exit, error, signal-killed)
 * and environment-variable-based provider resolution.
 */
import { mock, spyOn, describe, test, expect, beforeEach, afterEach } from 'bun:test';

// Mock server-manager before importing prisma-sync to prevent log file I/O
// and pino stream setup during test execution.
// Records log.warn output so the signal handed to normalizeExitCode is observable.
const warnings: string[] = [];

mock.module('./server-manager', () => ({
  ROOT_DIR: '/mock/root',
  log: {
    info: () => {},
    success: () => {},
    warn: (msg: string) => warnings.push(msg),
    error: () => {},
  },
}));

// The subprocess outcome returned by the mocked `spawn`; each entry-point test sets it.
let fakeProc: { exitCode: number | null; signalCode: number | string | null } = {
  exitCode: 0,
  signalCode: null,
};
const spawnedCmds: string[][] = [];

// NOTE: replaces Bun.spawn so syncDevSchema -> run() is exercised without running Prisma or a DB.
// mock.module('bun') does not intercept the built-in module, so the property is spied instead.
spyOn(Bun, 'spawn').mockImplementation(((opts: { cmd: string[] }) => {
  spawnedCmds.push(opts.cmd);
  return { exited: Promise.resolve(fakeProc.exitCode), ...fakeProc };
}) as unknown as typeof Bun.spawn);

const { normalizeExitCode, resolveDbProvider, syncDevSchema } = await import('./prisma-sync');

// ---------------------------------------------------------------------------
// normalizeExitCode
// ---------------------------------------------------------------------------

describe('normalizeExitCode', () => {
  test('exit 0 (正常終了) → 0 を返す', () => {
    expect(normalizeExitCode(0, null)).toBe(0);
  });

  test('exit 1 (schema エラー等) → 1 を返す', () => {
    expect(normalizeExitCode(1, null)).toBe(1);
  });

  test('exit 2 (その他の非0コード) → 2 を返す', () => {
    expect(normalizeExitCode(2, null)).toBe(2);
  });

  test.each([
    {
      desc: 'null + signalCode=SIGKILL (プロセス強制終了) → 1 を返す',
      signalCode: 'SIGKILL' as string | null | undefined,
    },
    {
      desc: 'null + signalCode=SIGTERM (プロセス終了シグナル) → 1 を返す',
      signalCode: 'SIGTERM' as string | null | undefined,
    },
    {
      desc: 'null + signalCode=null (signal なし・原因不明の終了) → 安全側として 1 を返す',
      signalCode: null as string | null | undefined,
    },
    {
      // NOTE: omits the second argument entirely (not just an explicit null) to cover the default-parameter path.
      desc: 'null + signalCode 省略 → 1 を返す',
      signalCode: undefined as string | null | undefined,
    },
  ])('$desc', ({ signalCode }) => {
    expect(normalizeExitCode(null, signalCode)).toBe(1);
  });

  // NOTE: newer @types/bun types `Subprocess.signalCode` as `number | Signals | null`;
  // the numeric form must type-check as the second argument.
  test('normalizeExitCode returns 1 for null exit code with numeric signal', () => {
    const signalCode: number | string | null = 9;
    expect(normalizeExitCode(null, signalCode)).toBe(1);
  });

  test('exit code 0 with numeric signal → そのまま 0 を返す', () => {
    expect(normalizeExitCode(0, 9)).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// syncDevSchema (production entry point of normalizeExitCode via run())
// ---------------------------------------------------------------------------

describe('syncDevSchema', () => {
  let savedProvider: string | undefined;

  beforeEach(() => {
    savedProvider = process.env.RAPITAS_DB_PROVIDER;
    process.env.RAPITAS_DB_PROVIDER = 'postgresql'; // skips the SQLite schema regeneration step
    spawnedCmds.length = 0;
    warnings.length = 0;
  });

  afterEach(() => {
    if (savedProvider === undefined) delete process.env.RAPITAS_DB_PROVIDER;
    else process.env.RAPITAS_DB_PROVIDER = savedProvider;
  });

  test('syncDevSchema treats a signal-killed subprocess as failure', async () => {
    // Bun reports exitCode=null and a numeric signal when the process is killed.
    fakeProc = { exitCode: null, signalCode: 9 };
    expect(await syncDevSchema()).toBe(false);
    expect(spawnedCmds).toHaveLength(1); // aborted at db push, generate never started
  });

  test.each([
    { desc: 'numeric', signalCode: 9 as number | string, expected: '9' },
    { desc: 'string', signalCode: 'SIGKILL' as number | string, expected: 'SIGKILL' },
  ])(
    'syncDevSchema passes the $desc signal on to normalizeExitCode',
    async ({ signalCode, expected }) => {
      // Dropping or nulling the second argument in run() leaves no warning and fails here.
      fakeProc = { exitCode: null, signalCode };
      expect(await syncDevSchema()).toBe(false);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(expected);
    },
  );

  test('syncDevSchema logs no signal warning for a plain non-zero exit', async () => {
    fakeProc = { exitCode: 1, signalCode: null };
    await syncDevSchema();
    expect(warnings).toHaveLength(0);
  });

  test('syncDevSchema succeeds when every subprocess exits 0', async () => {
    fakeProc = { exitCode: 0, signalCode: null };
    expect(await syncDevSchema({ generate: true })).toBe(true);
    expect(spawnedCmds).toHaveLength(2);
  });

  test('syncDevSchema fails when db push exits non-zero', async () => {
    fakeProc = { exitCode: 1, signalCode: null };
    expect(await syncDevSchema()).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// resolveDbProvider
// ---------------------------------------------------------------------------

describe('resolveDbProvider', () => {
  const ENV_KEYS = ['RAPITAS_DB_PROVIDER', 'DATABASE_URL'] as const;
  type EnvKey = (typeof ENV_KEYS)[number];
  const saved: Partial<Record<EnvKey, string | undefined>> = {};

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      saved[key] = process.env[key];
    }
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = saved[key] as string;
      }
    }
  });

  test.each([
    {
      desc: 'RAPITAS_DB_PROVIDER=sqlite → sqlite を返す',
      provider: 'sqlite',
      databaseUrl: undefined as string | undefined,
      expected: 'sqlite',
    },
    {
      desc: 'RAPITAS_DB_PROVIDER=postgresql → postgresql を返す',
      provider: 'postgresql',
      databaseUrl: undefined as string | undefined,
      expected: 'postgresql',
    },
    {
      desc: 'RAPITAS_DB_PROVIDER=postgresql が file: DATABASE_URL より優先される',
      provider: 'postgresql',
      databaseUrl: 'file:./dev.db' as string | undefined,
      expected: 'postgresql',
    },
    {
      desc: 'RAPITAS_DB_PROVIDER=sqlite が postgresql:// DATABASE_URL より優先される',
      provider: 'sqlite',
      databaseUrl: 'postgresql://localhost:5432/rapitas' as string | undefined,
      expected: 'sqlite',
    },
  ])('$desc', ({ provider, databaseUrl, expected }) => {
    process.env.RAPITAS_DB_PROVIDER = provider;
    if (databaseUrl !== undefined) {
      process.env.DATABASE_URL = databaseUrl;
    }
    expect(resolveDbProvider()).toBe(expected);
  });

  test('明示設定なし + DATABASE_URL=file:./dev.db → sqlite を返す', () => {
    delete process.env.RAPITAS_DB_PROVIDER;
    process.env.DATABASE_URL = 'file:./dev.db';
    expect(resolveDbProvider()).toBe('sqlite');
  });

  test('明示設定なし + DATABASE_URL=postgresql://... → postgresql を返す', () => {
    delete process.env.RAPITAS_DB_PROVIDER;
    process.env.DATABASE_URL = 'postgresql://localhost:5432/rapitas';
    expect(resolveDbProvider()).toBe('postgresql');
  });

  test('環境変数なし → デフォルト postgresql を返す', () => {
    delete process.env.RAPITAS_DB_PROVIDER;
    delete process.env.DATABASE_URL;
    expect(resolveDbProvider()).toBe('postgresql');
  });
});
