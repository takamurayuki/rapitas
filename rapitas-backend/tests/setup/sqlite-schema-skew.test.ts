/**
 * sqlite-schema-skew.test
 *
 * Boundary rows for filling the columns a shared Prisma Client expects and the
 * branch's init SQL lacks. The real-client reproduction lives in
 * sqlite-schema-skew.sqlite.test.ts.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import * as initSqlModule from '../../src/generated/sqlite-init-sql';
import { gitEnv, loadClientSql, type ClientSqlOptions } from './sqlite-client-sql';
import { SKEW_PREFIX, type SqlRead } from './sqlite-schema-skew';
import { composeTestInitSql, initSqlFilter } from './sqlite-schema-skew-plugin';

const root = mkdtempSync(join(tmpdir(), 'skew-unit-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function table(name: string, columns: string[], constraints: string[] = []): string {
  const body = [...columns, ...constraints].map((line) => `    ${line}`).join(',\n');
  return `-- CreateTable\nCREATE TABLE "${name}" (\n${body}\n);\n`;
}

const ID = '"id" INTEGER NOT NULL PRIMARY KEY';
const OLD = '"name" TEXT';
const ADDED = '"flag" BOOLEAN NOT NULL DEFAULT false';
const ok = (sql: string): SqlRead => ({ ok: true, sql });

function compose(branch: string, client: SqlRead, base: SqlRead = ok(branch)) {
  const lines: string[] = [];
  let baseReads = 0;
  const sql = composeTestInitSql(branch, {
    readClient: () => client,
    readBase: () => {
      baseReads += 1;
      return base;
    },
    report: (line) => lines.push(line),
  });
  return { sql, lines, baseReads };
}

function columnsOf(sql: string, name: string): string[] {
  const db = new Database(':memory:');
  try {
    db.exec(sql);
    return db
      .query<{ name: string }, []>(`PRAGMA table_info("${name}")`)
      .all()
      .map((row) => row.name);
  } finally {
    db.close();
  }
}

describe('composeTestInitSql', () => {
  test('leaves matching SQL untouched', () => {
    const sql = table('A', [ID, OLD]);
    expect(compose(sql, ok(sql))).toEqual({ sql, lines: [], baseReads: 0 });
  });

  test('fills a column develop added and names it', () => {
    const branch = table('A', [ID, OLD]);
    const result = compose(branch, ok(table('A', [ID, OLD, ADDED])));
    expect(columnsOf(result.sql, 'A')).toEqual(['id', 'name', 'flag']);
    expect(result.lines).toEqual([
      `${SKEW_PREFIX} 版のずれを補いました: A.flag （タスクの差分が原因ではありません）`,
    ]);
  });

  test('keeps a branch-only column and reports it', () => {
    // Covers both a column the branch added and one develop dropped (NOT NULL).
    const branch = table('A', [ID, '"mine" TEXT NOT NULL']);
    const result = compose(branch, ok(table('A', [ID])));
    expect(result.sql).toBe(branch);
    expect(result.lines).toEqual([
      `${SKEW_PREFIX} 版のずれ: 共有クライアントに無い列 A.mine （Prisma 経由の読み書きは失敗しうる）`,
    ]);
  });

  test('does not restore a column the branch removed', () => {
    const base = table('A', [ID, OLD]);
    const branch = table('A', [ID, '"title" TEXT']);
    const result = compose(branch, ok(base), ok(base));
    expect(result.sql).toBe(branch);
    expect(result.baseReads).toBe(1);
    expect(result.lines.join('\n')).toContain('A.title');
    expect(result.lines.join('\n')).not.toContain('補いました');
  });

  test('reports why the client SQL is unavailable', () => {
    const branch = table('A', [ID]);
    const failed = compose(branch, { ok: false, reason: 'schema.prisma が無い' });
    expect(failed.sql).toBe(branch);
    expect(failed.lines).toEqual([
      `${SKEW_PREFIX} 版のずれを確認できません。理由: schema.prisma が無い`,
    ]);
    const empty = compose(branch, ok(''));
    expect(empty.sql).toBe(branch);
    expect(empty.lines[0]).toContain('版のずれを確認できません');

    const lines: string[] = [];
    const thrown = composeTestInitSql(branch, {
      readClient: () => {
        throw new Error('boom');
      },
      readBase: () => ok(branch),
      report: (line) => lines.push(line),
    });
    expect(thrown).toBe(branch);
    expect(lines[0]).toContain('boom');

    const missing = loadClientSql({
      schemaPath: join(root, 'nowhere', 'schema.prisma'),
      cacheDir: join(root, 'cache-missing'),
      runDiff: () => table('A', [ID]),
    });
    expect(missing.ok).toBe(false);
    for (const runDiff of [
      () => '',
      (): string => {
        throw new Error('diff timed out');
      },
    ]) {
      const bad = loadClientSql({
        schemaPath: 'unused',
        cacheDir: join(root, 'cache-bad'),
        readSchema: () => 'model A {}',
        runDiff,
      });
      expect(bad.ok === false && bad.reason.length > 0).toBe(true);
    }
    // A failed CLI explains itself on stderr, not in the "Command failed" line.
    const cli = loadClientSql({
      schemaPath: 'unused',
      cacheDir: join(root, 'cache-cli'),
      readSchema: () => 'model A {}',
      runDiff: () => {
        throw Object.assign(new Error('Command failed: bun index.js'), {
          stderr: 'Loaded Prisma config from prisma.config.ts.\n\nError: P1012 bad schema\n',
        });
      },
    });
    expect(cli.ok === false && cli.reason).toContain('Error: P1012 bad schema');
  });

  test('fills several columns across tables', () => {
    const branch = table('A', [ID]) + table('B', [ID]) + table('C', [ID]);
    const client = table('A', [ID, OLD, ADDED]) + table('B', [ID, OLD]) + table('C', [ID]);
    const result = compose(branch, ok(client));
    expect(columnsOf(result.sql, 'A')).toEqual(['id', 'name', 'flag']);
    expect(columnsOf(result.sql, 'B')).toEqual(['id', 'name']);
    expect(columnsOf(result.sql, 'C')).toEqual(['id']);
    expect(result.lines[0]).toContain('A.name, A.flag, B.name');
    // Composing the result again finds nothing left to do.
    expect(compose(result.sql, ok(client)).lines).toEqual([]);
  });

  test('inserts columns before table constraints', () => {
    const fk = 'CONSTRAINT "A_p_fkey" FOREIGN KEY ("id") REFERENCES "P" ("id")';
    for (const constraints of [[fk], ['UNIQUE ("name")'], []]) {
      const branch = table('P', [ID]) + table('A', [ID, OLD], constraints);
      const client = table('P', [ID]) + table('A', [ID, OLD, ADDED], constraints);
      const result = compose(branch, ok(client));
      expect(columnsOf(result.sql, 'A')).toEqual(['id', 'name', 'flag']);
    }
  });

  test('parses CRLF and punctuated defaults', () => {
    const punctuated = `"note" TEXT NOT NULL DEFAULT 'a, (b); c'`;
    const branch = table('A', [ID]).replace(/\n/g, '\r\n');
    const result = compose(branch, ok(table('A', [ID, punctuated, ADDED])));
    expect(columnsOf(result.sql, 'A')).toEqual(['id', 'note', 'flag']);
    expect(result.sql).toContain(punctuated);
  });

  test('reports columns it cannot fill when the base is unreadable', () => {
    const branch = table('A', [ID]);
    const result = compose(branch, ok(table('A', [ID, ADDED])), {
      ok: false,
      reason: 'git merge-base failed',
    });
    expect(result.sql).toBe(branch);
    expect(result.lines).toEqual([
      `${SKEW_PREFIX} 版のずれを補えません: A.flag 理由: 基点の初期化 SQL を読めない (git merge-base failed)`,
    ]);
  });

  test('reports a missing table without adding it', () => {
    const branch = table('A', [ID]);
    const result = compose(branch, ok(table('A', [ID]) + table('New', [ID])));
    expect(result.sql).toBe(branch);
    expect(result.lines).toEqual([
      `${SKEW_PREFIX} 版のずれを補えません: 表 New 理由: 表の追加は対象外`,
    ]);
    // A table the branch itself dropped is not skew.
    const dropped = compose(branch, ok(branch + table('Gone', [ID])), ok(table('Gone', [ID])));
    expect(dropped.lines).toEqual([]);
  });
});

describe('loadClientSql cache', () => {
  const SQL = table('A', [ID]);
  const options = (dir: string, over: Partial<ClientSqlOptions> = {}): ClientSqlOptions => ({
    schemaPath: 'unused',
    cacheDir: join(root, dir),
    readSchema: () => 'model A {}',
    runDiff: () => SQL,
    ...over,
  });

  test('regenerates a broken cache', () => {
    let runs = 0;
    const counted = options('broken', {
      runDiff: () => {
        runs += 1;
        return SQL;
      },
    });
    expect(loadClientSql(counted)).toEqual(ok(SQL));
    expect(loadClientSql(counted)).toEqual(ok(SQL));
    expect(runs).toBe(1);
    const [cached] = readdirSync(counted.cacheDir);
    writeFileSync(join(counted.cacheDir, cached), 'CREATE TABLE "A" (truncated');
    expect(loadClientSql(counted)).toEqual(ok(SQL));
    expect(runs).toBe(2);
  });

  test('derives the cache name and SQL from one schema read', () => {
    let reads = 0;
    let diffed = '';
    const result = loadClientSql(
      options('single-read', {
        readSchema: () => `schema-${++reads}`,
        runDiff: (copy) => {
          diffed = readFileSync(copy, 'utf8');
          return SQL;
        },
      }),
    );
    expect(result.ok).toBe(true);
    expect(reads).toBe(1);
    expect(diffed).toBe('schema-1');
    const hash = createHash('sha256').update('schema-1').digest('hex');
    expect(readdirSync(join(root, 'single-read'))).toEqual([`${hash}.sql`]);
  });

  test('writes scratch files only inside a fresh private folder', () => {
    const cacheDir = join(root, 'private');
    const written: string[] = [];
    const modes: number[] = [];
    const observe = (path: string) => {
      written.push(dirname(path));
      modes.push(statSync(path).mode & 0o077);
    };
    loadClientSql(
      options('private', {
        runDiff: (copy) => {
          observe(copy);
          return SQL;
        },
        rename: (from, to) => {
          observe(from);
          renameSync(from, to);
        },
      }),
    );
    expect(written).toHaveLength(2);
    for (const folder of written) {
      expect(folder).not.toBe(cacheDir);
      expect(dirname(folder)).toBe(cacheDir);
    }
    // Windows reports no POSIX permission bits.
    if (process.platform !== 'win32') expect(modes).toEqual([0, 0]);
    expect(readdirSync(cacheDir)).toHaveLength(1);
  });

  test('uses generated SQL when rename fails', () => {
    const result = loadClientSql(
      options('rename', {
        rename: () => {
          throw new Error('EPERM');
        },
      }),
    );
    expect(result).toEqual(ok(SQL));
    expect(readdirSync(join(root, 'rename'))).toEqual([]);
  });
});

describe('wiring', () => {
  test('matches only the real init SQL path', () => {
    for (const path of [
      'C:\\repo\\rapitas-backend\\src\\generated\\sqlite-init-sql.ts',
      '/home/ci/repo/rapitas-backend/src/generated/sqlite-init-sql.ts',
    ]) {
      const filter = initSqlFilter(path);
      expect(filter.test(path)).toBe(true);
      expect(filter.test(path.replace(/\\/g, '/'))).toBe(true);
      expect(filter.test(path.replace(/\//g, '\\'))).toBe(true);
      expect(filter.test(path.replace(/src([\\/])/, 'tests$1config$1fixtures$1task1560$1'))).toBe(
        false,
      );
      expect(filter.test(`${path}.bak`)).toBe(false);
    }
  });

  test('strips inherited git variables', () => {
    const env = gitEnv({
      GIT_DIR: 'x',
      GIT_WORK_TREE: 'x',
      GIT_INDEX_FILE: 'x',
      GIT_COMMON_DIR: 'x',
      PATH: 'p',
    });
    expect(env).toEqual({ PATH: 'p' });
  });

  test('is wired through bunfig preload', () => {
    const exports = initSqlModule as Record<string, unknown>;
    expect(exports.SQLITE_SCHEMA_SKEW_CHECKED).toBe(true);
    expect(initSqlModule.SQLITE_INIT_SQL).toContain('CREATE TABLE "UserSettings"');
  });
});
