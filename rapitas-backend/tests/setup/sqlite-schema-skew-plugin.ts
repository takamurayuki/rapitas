/**
 * sqlite-schema-skew-plugin
 *
 * Intercepts the import of src/generated/sqlite-init-sql.ts during test runs so
 * temporary SQLite databases match the shared Prisma Client. Not used by product
 * code: only the test preload and the probe runner register it.
 */
import { plugin } from 'bun';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadClientSql, readBaseSql, runPrismaDiff } from './sqlite-client-sql';
import { extractInitSql, resolveSkew, SKEW_PREFIX, type SqlRead } from './sqlite-schema-skew';

/** Where the two other SQL versions come from and where the lines go. */
export interface SkewDeps {
  readClient: () => SqlRead;
  readBase: () => SqlRead;
  report: (line: string) => void;
}

/** Paths of the checkout under test. */
export interface SkewOptions {
  /** rapitas-backend holding the init SQL and its git history / 対象の backend */
  backendDir: string;
  /** schema.prisma of the generated client / クライアント同梱の定義 */
  schemaPath?: string;
  /** prisma/build/index.js / CLI の場所 */
  prismaCli?: string;
  /** Cache folder for the client SQL / SQL の保存先 */
  cacheDir?: string;
}

/**
 * Init SQL with the skewed columns added. Never throws: about 90 test files load
 * this SQL, so a failed check must leave them running on the branch's own SQL.
 *
 * @param sql - Init SQL of the branch / ブランチの初期化 SQL
 * @param deps - Readers and the line sink / 読み取りと出力先
 * @returns SQL to apply to a temporary database / 一時 DB に流す SQL
 */
export function composeTestInitSql(sql: string, deps: SkewDeps): string {
  try {
    const result = resolveSkew(sql, deps.readClient, deps.readBase);
    for (const line of result.lines) deps.report(line);
    return result.sql;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    deps.report(`${SKEW_PREFIX} 版のずれを確認できません。理由: ${reason}`);
    return sql;
  }
}

/**
 * Filter matching one absolute file path with either separator.
 *
 * @param initSqlPath - Absolute path of the init SQL module / 初期化 SQL の絶対パス
 * @returns Anchored filter; case-insensitive for drive-letter paths / 絞り込みの正規表現
 */
export function initSqlFilter(initSqlPath: string): RegExp {
  const parts = initSqlPath
    .split(/[\\/]/)
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(`^${parts.join('[\\\\/]')}$`, /^[a-z]:/i.test(initSqlPath) ? 'i' : '');
}

function depsFor(options: SkewOptions): SkewDeps {
  const { backendDir } = options;
  const prismaCli =
    options.prismaCli ?? join(backendDir, 'node_modules', 'prisma', 'build', 'index.js');
  return {
    readClient: () =>
      loadClientSql({
        schemaPath:
          options.schemaPath ?? join(backendDir, 'generated', 'prisma-sqlite', 'schema.prisma'),
        cacheDir: options.cacheDir ?? join(tmpdir(), 'rapitas-sqlite-client-sql'),
        runDiff: (schemaCopy) => runPrismaDiff(prismaCli, backendDir, schemaCopy),
      }),
    readBase: () => readBaseSql(backendDir),
    report: (line) => process.stderr.write(`${line}\n`),
  };
}

function transformSource(source: string, deps: SkewDeps): string {
  const original = extractInitSql(source);
  let output = source;
  if (original === null) {
    deps.report(`${SKEW_PREFIX} 版のずれを確認できません。理由: 初期化 SQL の形が読めない`);
  } else {
    const composed = composeTestInitSql(original, deps);
    // A function replacer keeps `$` sequences in the SQL literal.
    if (composed !== original) {
      output = source.replace(/String\.raw`[\s\S]*?(?<!\\)`/, () => JSON.stringify(composed));
    }
  }
  return `${output}\nexport const SQLITE_SCHEMA_SKEW_CHECKED = true;\n`;
}

/**
 * Register the runtime plugin for one backend checkout.
 *
 * @param options - Paths of the checkout under test / 対象のパス
 */
export function registerSqliteSchemaSkew(options: SkewOptions): void {
  const filter = initSqlFilter(join(options.backendDir, 'src', 'generated', 'sqlite-init-sql.ts'));
  plugin({
    name: 'sqlite-schema-skew',
    setup(build) {
      build.onLoad({ filter }, (args) => ({
        contents: transformSource(readFileSync(args.path, 'utf8'), depsFor(options)),
        loader: 'ts',
      }));
    },
  });
}
