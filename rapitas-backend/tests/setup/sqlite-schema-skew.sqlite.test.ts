/**
 * sqlite-schema-skew.sqlite.test
 *
 * Reproduces task 1732 with the real shared client: a throwaway checkout whose
 * init SQL predates a column develop added, run in child processes with and
 * without the skew plugin.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { gitEnv } from './sqlite-client-sql';
import { SKEW_PREFIX } from './sqlite-schema-skew';
import { runSqliteProbe } from './sqlite-skew-probe';

const CHILD_TIMEOUT_MS = 120_000;
const COLUMN = 'noteMemoryEnabled';
const FILLED_LINE = `${SKEW_PREFIX} 版のずれを補いました: UserSettings.${COLUMN}`;
const backendDir = resolve(import.meta.dir, '..', '..');
const posix = (path: string): string => path.split(sep).join('/');

let repo: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: gitEnv(process.env) as NodeJS.ProcessEnv,
  }).trim();
}

function write(name: string, content: string): void {
  writeFileSync(join(repo, name), content);
}

async function runChildTest(testFile: string, preload: boolean) {
  const child = Bun.spawn(
    [
      process.execPath,
      'test',
      '--isolate',
      ...(preload ? ['--preload', './preload.ts'] : []),
      testFile,
    ],
    { cwd: repo, stdout: 'pipe', stderr: 'pipe' },
  );
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, output: `${out}\n${err}` };
}

beforeAll(() => {
  const worktreeHead = git(backendDir, 'rev-parse', 'HEAD');
  repo = mkdtempSync(join(tmpdir(), 'skew-1732-'));
  mkdirSync(join(repo, 'src', 'generated'), { recursive: true });

  const source = readFileSync(join(backendDir, 'src', 'generated', 'sqlite-init-sql.ts'), 'utf8');
  const stale = source.replace(new RegExp(`^ +"${COLUMN}" [^\\n]*,\\r?\\n`, 'm'), '');
  if (stale === source) throw new Error(`could not remove ${COLUMN} from the init SQL`);
  write('src/generated/sqlite-init-sql.ts', stale);

  git(repo, 'init', '-q', '-b', 'develop');
  git(repo, 'config', 'user.name', 'skew-test');
  git(repo, 'config', 'user.email', 'skew-test@example.invalid');
  git(repo, 'config', 'commit.gpgsign', 'false');
  git(repo, 'config', 'core.hooksPath', 'no-hooks');
  git(repo, 'add', 'src');
  git(repo, 'commit', '-q', '-m', 'base without the column');
  // The fixture must never have written into the checkout under test.
  expect(git(backendDir, 'rev-parse', 'HEAD')).toBe(worktreeHead);

  write(
    'preload.ts',
    [
      `import { registerSqliteSchemaSkew } from '${posix(join(import.meta.dir, 'sqlite-schema-skew-plugin'))}';`,
      'registerSqliteSchemaSkew({',
      '  backendDir: import.meta.dir,',
      `  schemaPath: '${posix(join(backendDir, 'generated', 'prisma-sqlite', 'schema.prisma'))}',`,
      `  prismaCli: '${posix(join(backendDir, 'node_modules', 'prisma', 'build', 'index.js'))}',`,
      "  cacheDir: import.meta.dir + '/cache',",
      '});',
    ].join('\n'),
  );
  write(
    'repro.test.ts',
    [
      "import { expect, test } from 'bun:test';",
      "import { Database } from 'bun:sqlite';",
      "import { SQLITE_INIT_SQL } from './src/generated/sqlite-init-sql';",
      `import { PrismaClient } from '${posix(join(backendDir, 'generated', 'prisma-sqlite'))}';`,
      "test('reads user settings', async () => {",
      "  const file = import.meta.dir.replaceAll('\\\\', '/') + '/' + process.pid + '.db';",
      '  const raw = new Database(file);',
      '  raw.exec(SQLITE_INIT_SQL);',
      '  raw.close();',
      "  const prisma = new PrismaClient({ datasourceUrl: 'file:' + file });",
      '  try {',
      '    await prisma.userSettings.create({ data: {} });',
      '    const row = await prisma.userSettings.findFirst();',
      `    expect(typeof row?.${COLUMN}).toBe('boolean');`,
      '  } finally {',
      '    await prisma.$disconnect();',
      '  }',
      '}, 60_000);',
    ].join('\n'),
  );
  write(
    'unrelated.test.ts',
    [
      "import { expect, test } from 'bun:test';",
      "import { SQLITE_INIT_SQL } from './src/generated/sqlite-init-sql';",
      "test('unrelated-failure-marker', () => {",
      `  expect(SQLITE_INIT_SQL).toContain('"${COLUMN}"');`,
      "  expect('actual-value').toBe('expected-value');",
      '});',
    ].join('\n'),
  );
  write(
    'probe.ts',
    [
      "import { SQLITE_INIT_SQL } from './src/generated/sqlite-init-sql';",
      `console.log(SQLITE_INIT_SQL.includes('"${COLUMN}"') ? 'filled' : 'stale');`,
      'process.exit(Number(process.argv[2] ?? 0));',
    ].join('\n'),
  );
  // git on a loaded Windows machine has exceeded the 5s hook default.
}, CHILD_TIMEOUT_MS);

afterAll(() => {
  try {
    rmSync(repo, { recursive: true, force: true });
  } catch {
    // A just-exited child can still hold the SQLite file on Windows; the test
    // scratch folder is pruned later.
  }
});

describe('version skew with the real client', () => {
  test(
    'reproduces task 1732 and passes with the preload',
    async () => {
      const without = await runChildTest('./repro.test.ts', false);
      expect(without.code).not.toBe(0);
      expect(without.output).toContain(COLUMN);
      expect(without.output).toContain('does not exist');

      const withPreload = await runChildTest('./repro.test.ts', true);
      expect(withPreload.output).toContain(FILLED_LINE);
      expect(withPreload.code).toBe(0);
    },
    CHILD_TIMEOUT_MS,
  );

  test(
    'keeps an unrelated failure failing',
    async () => {
      const result = await runChildTest('./unrelated.test.ts', true);
      expect(result.code).not.toBe(0);
      expect(result.output).toContain(FILLED_LINE);
      expect(result.output).toContain('expected-value');
      expect(result.output).toContain('unrelated-failure-marker');
    },
    CHILD_TIMEOUT_MS,
  );

  test(
    'runs a probe with the skew preload and forwards its line',
    async () => {
      const lines: string[] = [];
      const result = await runSqliteProbe({
        script: join(repo, 'probe.ts'),
        cwd: repo,
        preload: join(repo, 'preload.ts'),
        forward: (line) => lines.push(line),
      });
      expect(result.out.trim()).toBe('filled');
      expect(result.code).toBe(0);
      // NOTE: A branch that adds a column also gets a real "shared client is
      // older" line, so count the filled line and require only skew lines.
      expect(lines.filter((line) => line.includes(FILLED_LINE))).toHaveLength(1);
      expect(lines.filter((line) => !line.includes(SKEW_PREFIX))).toEqual([]);

      const failed = await runSqliteProbe({
        script: join(repo, 'probe.ts'),
        args: ['3'],
        cwd: repo,
        preload: join(repo, 'preload.ts'),
        forward: () => {},
      });
      expect(failed.code).toBe(3);

      // Without an override the checkout's own preload is applied.
      write(
        'default-probe.ts',
        [
          `import * as initSql from '${posix(join(backendDir, 'src', 'generated', 'sqlite-init-sql'))}';`,
          'console.log(String((initSql as Record<string, unknown>).SQLITE_SCHEMA_SKEW_CHECKED));',
        ].join('\n'),
      );
      const wired = await runSqliteProbe({
        script: join(repo, 'default-probe.ts'),
        cwd: backendDir,
        forward: () => {},
      });
      expect(wired.out.trim()).toBe('true');
    },
    CHILD_TIMEOUT_MS,
  );
});
