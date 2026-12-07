/**
 * sqlite-client-sql
 *
 * The I/O behind the skew check: SQL derived from the shared client's own
 * schema.prisma (cached by content hash) and the init SQL at the branch point.
 * Not responsible for comparing them (sqlite-schema-skew). Everything is
 * synchronous because Bun's runtime onLoad must also serve require().
 *
 * NOTE: Must not import config/desktop-sqlite — that loads the init SQL before
 * the preload can intercept it.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { extractInitSql, type SqlRead } from './sqlite-schema-skew';

const DIFF_TIMEOUT_MS = 30_000;
const GIT_TIMEOUT_MS = 10_000;
const MAX_OUTPUT = 32 * 1024 * 1024;
const CACHE_HEADER = '-- sha256:';
// A hook or parent git process exports these and would redirect git elsewhere.
const GIT_LOCATION_VARS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR'];

/** Inputs of {@link loadClientSql}. */
export interface ClientSqlOptions {
  /** schema.prisma shipped inside the generated client / 生成クライアント同梱の定義 */
  schemaPath: string;
  /** Folder for the cached SQL / SQL の保存先 */
  cacheDir: string;
  /** Turns a schema file into SQL / 定義ファイルから SQL を作る */
  runDiff: (schemaCopy: string) => string;
  /** Overrides reading schemaPath (tests) / 定義の読み取りの差し替え */
  readSchema?: () => string;
  /** Overrides the cache publish step (tests) / 確定処理の差し替え */
  rename?: (from: string, to: string) => void;
}

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');
// A failed child explains itself on stderr; the message only repeats the command.
function message(error: unknown): string {
  const { stderr } = (error ?? {}) as { stderr?: unknown };
  const text =
    (typeof stderr === 'string' && stderr.trim()) ||
    (error instanceof Error ? error.message : String(error));
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('Loaded Prisma config'))
    .join(' ')
    .slice(0, 300);
}

function readCache(path: string): string | null {
  try {
    const content = readFileSync(path, 'utf8');
    const end = content.indexOf('\n');
    const body = content.slice(end + 1);
    return content.slice(0, end) === `${CACHE_HEADER}${sha256(body)}` ? body : null;
  } catch {
    return null;
  }
}

/**
 * SQL for exactly the schema the shared client was generated from.
 *
 * @param options - Paths and the diff runner / 入力
 * @returns The SQL, or why it could not be produced / SQL、または作れない理由
 */
export function loadClientSql(options: ClientSqlOptions): SqlRead {
  const { cacheDir, rename = renameSync } = options;
  try {
    // One read decides both the cache name and the diff input: the client may be
    // regenerated while we run.
    const schema = options.readSchema?.() ?? readFileSync(options.schemaPath, 'utf8');
    const cachePath = join(cacheDir, `${sha256(schema)}.sql`);
    const cached = readCache(cachePath);
    if (cached !== null) return { ok: true, sql: cached };

    // The cache lives under the shared OS temp folder: write only inside a fresh
    // owner-only folder so another user cannot pre-create or redirect a file.
    mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    const scratch = mkdtempSync(join(cacheDir, 'gen-'));
    const schemaCopy = join(scratch, 'schema.prisma');
    const pending = join(scratch, 'pending.sql');
    try {
      writeFileSync(schemaCopy, schema, { mode: 0o600, flag: 'wx' });
      const sql = options.runDiff(schemaCopy);
      if (!sql.includes('CREATE TABLE')) {
        return { ok: false, reason: 'migrate diff の出力に表が無い' };
      }
      try {
        const body = `${CACHE_HEADER}${sha256(sql)}\n${sql}`;
        writeFileSync(pending, body, { mode: 0o600, flag: 'wx' });
        rename(pending, cachePath);
      } catch {
        // A reader holding the target (Windows) only costs the next run a diff.
      }
      return { ok: true, sql };
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  } catch (error) {
    return { ok: false, reason: `クライアント側の SQL を作れない (${message(error)})` };
  }
}

/**
 * Run `prisma migrate diff` from an empty database. Connects to no database and
 * writes no generated files.
 *
 * @param prismaCli - Path of prisma/build/index.js / CLI の場所
 * @param cwd - Working directory / 実行ディレクトリ
 * @param schemaPath - Schema to render / 対象の定義
 * @returns The SQL script / SQL
 * @throws {Error} When the CLI fails or exceeds 30s / CLI の失敗か時間切れ
 */
export function runPrismaDiff(prismaCli: string, cwd: string, schemaPath: string): string {
  return execFileSync(
    process.execPath,
    [prismaCli, 'migrate', 'diff', '--from-empty', '--to-schema-datamodel', schemaPath, '--script'],
    {
      cwd,
      encoding: 'utf8',
      timeout: DIFF_TIMEOUT_MS,
      maxBuffer: MAX_OUTPUT,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, DATABASE_URL: 'file:./unused.db', CHECKPOINT_DISABLE: '1' },
    },
  );
}

/**
 * Copy of an environment without the variables that relocate git.
 *
 * @param env - Source environment / 元の環境変数
 * @returns The cleaned copy / 除いた写し
 */
export function gitEnv(
  env: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const copy = { ...env };
  for (const name of GIT_LOCATION_VARS) delete copy[name];
  return copy;
}

/**
 * Init SQL as it was where this branch left develop.
 *
 * @param backendDir - rapitas-backend of the checkout under test / 対象の backend
 * @returns The SQL, or why it could not be read / SQL、または読めない理由
 */
export function readBaseSql(backendDir: string): SqlRead {
  const git = (args: string[]): string =>
    execFileSync('git', args, {
      cwd: backendDir,
      encoding: 'utf8',
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: MAX_OUTPUT,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: gitEnv(process.env) as NodeJS.ProcessEnv,
    });
  let failure = 'origin/develop も develop も無い';
  // Shallow or single-branch clones may have only one of the two refs.
  for (const refs of [['origin/develop', 'develop'], ['origin/develop'], ['develop']]) {
    try {
      const base = git(['merge-base', 'HEAD', ...refs]).trim();
      const sql = extractInitSql(git(['show', `${base}:./src/generated/sqlite-init-sql.ts`]));
      return sql === null
        ? { ok: false, reason: '基点の初期化 SQL の形が読めない' }
        : { ok: true, sql };
    } catch (error) {
      failure = message(error);
    }
  }
  return { ok: false, reason: failure };
}
