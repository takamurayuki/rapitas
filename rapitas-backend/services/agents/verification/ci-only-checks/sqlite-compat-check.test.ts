/**
 * sqlite-compat-check — target selection, forced env and verdict (task 1686).
 *
 * Uses a temporary directory and a fake runner; only the last case spawns a
 * real `bun test`, to prove the forced env reaches the child process. No case
 * opens a database.
 */
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { CmdResult } from '../verify-command-runner';
import { sqliteCompatCheck, sqliteCompatEnv, type SqliteRun } from './sqlite-compat-check';

setDefaultTimeout(120_000);

const LIST = 'rapitas-backend/scripts/sqlite-compat-tests.txt';
const KEYS = ['RAPITAS_VERIFY_TESTS', 'DATABASE_URL', 'RAPITAS_DB_PROVIDER', 'NODE_ENV'] as const;
let saved: Record<string, string | undefined> = {};
let dir = '';

const write = (rel: string, body: string) => {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), body);
};

beforeEach(() => {
  saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  delete process.env.RAPITAS_VERIFY_TESTS;
  dir = mkdtempSync(join(tmpdir(), 'rapitas-sqlite-compat-'));
});
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  rmSync(dir, { recursive: true, force: true });
});

/** A listed test, an unlisted test and a list with comments and blank lines. */
function seed(listed = ['services/a.test.ts']): void {
  write(LIST, `# comment\n\n# services/commented.test.ts\n${listed.join('\n')}\n`);
  write('rapitas-backend/services/a.test.ts', '');
  write('rapitas-backend/services/other.test.ts', '');
  write('rapitas-backend/services/commented.test.ts', '');
}

function fakeRun(res: Partial<CmdResult> = {}) {
  const calls: Array<{ command: string; cwd: string; env: NodeJS.ProcessEnv }> = [];
  const run: SqliteRun = async (command, cwd, _timeoutMs, env) => {
    calls.push({ command, cwd, env });
    return { code: 0, stdout: '', stderr: '', ...res };
  };
  return { calls, run };
}

describe('sqliteCompatCheck targets', () => {
  test('a repository without the list gets no check', async () => {
    expect(await sqliteCompatCheck(dir, ['rapitas-backend/services/a.test.ts'])).toBeNull();
  });

  test('no changed test on the list means not applicable, not "not executed"', async () => {
    seed();
    const { calls, run } = fakeRun();
    for (const changed of [
      [],
      ['rapitas-frontend/src/a.test.ts'],
      ['services/a.test.ts'],
      ['rapitas-backend/services/other.test.ts'],
      ['rapitas-backend/services/commented.test.ts'],
    ]) {
      const check = await sqliteCompatCheck(dir, changed, { run });
      expect(check).toMatchObject({ ran: false, ok: true, errorCount: 0 });
      expect(check?.notExecuted).toBeUndefined();
      expect(check?.details).toContain('対象なし');
    }
    expect(calls).toHaveLength(0);
  });

  test('a deleted listed test is not run', async () => {
    seed(['services/gone.test.ts']);
    const { calls, run } = fakeRun();
    const check = await sqliteCompatCheck(dir, ['rapitas-backend/services/gone.test.ts'], { run });
    expect(check?.ran).toBe(false);
    expect(calls).toHaveLength(0);
  });

  test('only the changed listed tests run, in rapitas-backend, with the CI env', async () => {
    // A path listed twice is run once.
    seed(['services/a.test.ts', 'services/a.test.ts']);
    process.env.DATABASE_URL = 'file:./disposable-1686.db';
    const { calls, run } = fakeRun();
    const check = await sqliteCompatCheck(
      dir,
      ['rapitas-backend/services/a.test.ts', 'rapitas-backend/services/other.test.ts'],
      { run },
    );
    expect(check).toMatchObject({ name: 'sqlite-compat', ran: true, ok: true });
    expect(check?.details).toMatch(/所要 \d+ ms/);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.command).toStartWith('bun test --isolate');
    expect(calls[0]!.command.match(/"services\/a\.test\.ts"/g)).toHaveLength(1);
    expect(calls[0]!.command).not.toContain('other.test.ts');
    expect(calls[0]!.cwd).toBe(join(dir, 'rapitas-backend'));
    expect(calls[0]!.env.DATABASE_URL).toBe('file:./rapitas-ci.db');
    expect(calls[0]!.env.RAPITAS_DB_PROVIDER).toBe('sqlite');
  });
});

describe('sqliteCompatCheck verdict', () => {
  const changed = ['rapitas-backend/services/a.test.ts'];

  test('a failing run and a timeout are failures', async () => {
    seed();
    for (const res of [{ code: 1 }, { code: 124, failure: 'timeout' as const }]) {
      const check = await sqliteCompatCheck(dir, changed, { run: fakeRun(res).run });
      expect(check).toMatchObject({ ran: true, ok: false, errorCount: 1 });
      expect(check?.failureFiles).toEqual(changed);
    }
  });

  test('a run killed by a signal with code 0 is a failure, not a pass', async () => {
    seed();
    // verify-command-runner turns close(code=null) into code 0 + failure 'signal'.
    for (const failure of ['signal', 'child-error', 'output-limit'] as const) {
      const check = await sqliteCompatCheck(dir, changed, {
        run: fakeRun({ code: 0, failure }).run,
      });
      expect(check).toMatchObject({ ran: true, ok: false, errorCount: 1 });
      expect(check?.details).toContain(failure);
    }
  });

  test('a spawn failure or a throwing runner is unverifiable, never a pass', async () => {
    seed();
    const spawnFail = fakeRun({ code: 1, failure: 'spawn' }).run;
    const throws: SqliteRun = async () => {
      throw new Error('boom');
    };
    for (const run of [spawnFail, throws]) {
      const check = await sqliteCompatCheck(dir, changed, { run });
      expect(check).toMatchObject({ ok: false, unverifiable: true });
    }
  });

  test('RAPITAS_VERIFY_TESTS off reports "not executed"', async () => {
    seed();
    for (const flag of ['0', 'false']) {
      process.env.RAPITAS_VERIFY_TESTS = flag;
      const { calls, run } = fakeRun();
      const check = await sqliteCompatCheck(dir, changed, { run });
      expect(check).toMatchObject({ ran: false, ok: true, notExecuted: true });
      expect(calls).toHaveLength(0);
    }
  });

  test('a listed path that cannot be passed to a shell fails', async () => {
    seed(['services/a;b.test.ts']);
    write('rapitas-backend/services/a;b.test.ts', '');
    const { calls, run } = fakeRun();
    const check = await sqliteCompatCheck(dir, ['rapitas-backend/services/a;b.test.ts'], { run });
    expect(check).toMatchObject({ ran: true, ok: false, errorCount: 1 });
    expect(calls).toHaveLength(0);
  });
});

describe('sqlite env', () => {
  test('overrides whatever the parent holds, in any letter case', () => {
    const env = sqliteCompatEnv({
      database_url: 'postgres://parent',
      RAPITAS_DB_PROVIDER: 'postgres',
      KEEP: '1',
    });
    expect(env).toEqual({
      KEEP: '1',
      RAPITAS_DB_PROVIDER: 'sqlite',
      DATABASE_URL: 'file:./rapitas-ci.db',
    });
  });

  test('reaches a real child through the production launcher', async () => {
    seed();
    write(
      'rapitas-backend/services/a.test.ts',
      [
        "import { expect, test } from 'bun:test';",
        "test('env', () => {",
        "  expect(process.env.DATABASE_URL).toBe('file:./rapitas-ci.db');",
        "  expect(process.env.RAPITAS_DB_PROVIDER).toBe('sqlite');",
        '});',
        '',
      ].join('\n'),
    );
    process.env.DATABASE_URL = 'file:./disposable-1686.db';
    // NODE_ENV=test would bypass the low-priority launcher the backend really uses.
    process.env.NODE_ENV = 'production';
    const check = await sqliteCompatCheck(dir, ['rapitas-backend/services/a.test.ts']);
    expect(check?.details).toContain('passed');
    expect(check).toMatchObject({ ran: true, ok: true, passedCount: 1 });
  });
});
