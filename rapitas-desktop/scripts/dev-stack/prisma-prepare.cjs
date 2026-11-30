'use strict';
/**
 * prisma-prepare
 *
 * Generates the desktop SQLite Prisma client and init SQL, skipping unchanged inputs.
 */
const childProcess = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

/**
 * @param {{backendDir: string, dataDir: string, dbPath: string, execSync?: Function}} deps -
 *   Paths / 各パス
 * @returns {object} syncDatabaseAndGenerateClient / DB 準備関数
 */
function createPrismaPrepare(deps) {
  const { backendDir: BACKEND_DIR, dataDir: DESKTOP_DATA_DIR, dbPath: DESKTOP_DB_PATH } = deps;
  const execSync = deps.execSync || childProcess.execSync;

  // ─── Prisma prepare cache ───
  // `prisma generate` + init-SQL regeneration is the dominant dev-startup cost
  // (multiple seconds) and previously ran on EVERY (re)start regardless of whether
  // anything changed. We stamp the inputs that determine the output and skip the
  // whole step when they're unchanged AND the generated artifacts still exist.
  const PRISMA_PREPARE_STAMP = path.join(DESKTOP_DATA_DIR, '.prisma-prepare-stamp');
  const PRISMA_SCHEMA_SOURCE_DIR = path.join(BACKEND_DIR, 'prisma', 'schema');
  const SQLITE_INIT_SQL_OUTPUT = path.join(BACKEND_DIR, 'src', 'generated', 'sqlite-init-sql.ts');
  // The sqlite schema's custom `output` (prisma/schema.desktop/_generators.prisma)
  // — separate from the postgres schema's own `generated/prisma-postgres` folder,
  // so a concurrently-running postgres dev backend can no longer clobber this
  // desktop client (or vice versa). See prisma/schema/_generators.prisma for why.
  const PRISMA_CLIENT_OUTPUT = path.join(BACKEND_DIR, 'generated', 'prisma-sqlite', 'index.js');
  // The POSTGRES client. Desktop dev never queries postgres, but this client is
  // what `tsc` types `config/database.ts` against — and the pre-push hook runs
  // tsc. Generating only the sqlite client left the postgres one stale the moment
  // a model was added, which made the typecheck fail and blocked EVERY push from
  // this checkout with no way to recover: dev startup did not regenerate it, so
  // restarting could not clear it either. Measured 2026-08-24: 16 standing type
  // errors and 15 unpushed commits. `prisma generate` reads the schema only and
  // needs no live database, so generating it here costs nothing but time.
  const PRISMA_POSTGRES_CLIENT_OUTPUT = path.join(
    BACKEND_DIR,
    'generated',
    'prisma-postgres',
    'index.js',
  );

  /**
   * Hash every input that affects the generated Prisma clients / init SQL.
   * A change in any of these must force a regenerate, so all are folded in:
   * the source schema files, the scripts that transform them, and the Prisma
   * version (generated client format can change across versions).
   * @returns {string} hex digest, or "" if inputs can't be read (forces regenerate)
   */
  function computePrismaPrepareHash() {
    try {
      const hash = crypto.createHash('sha256');
      // Source Prisma schema files (prismaSchemaFolder layout under prisma/schema/).
      const schemaFiles = fs
        .readdirSync(PRISMA_SCHEMA_SOURCE_DIR)
        .filter((f) => f.endsWith('.prisma'))
        .sort();
      for (const file of schemaFiles) {
        hash.update(file);
        hash.update(fs.readFileSync(path.join(PRISMA_SCHEMA_SOURCE_DIR, file)));
      }
      // The transform scripts themselves — their logic affects the output.
      for (const script of ['generate-sqlite-prisma-schema.cjs', 'generate-sqlite-init-sql.cjs']) {
        hash.update(fs.readFileSync(path.join(BACKEND_DIR, 'scripts', script)));
      }
      const pkg = JSON.parse(fs.readFileSync(path.join(BACKEND_DIR, 'package.json'), 'utf8'));
      hash.update(String(pkg.devDependencies?.prisma || ''));
      hash.update(String(pkg.dependencies?.['@prisma/client'] || ''));
      return hash.digest('hex');
    } catch {
      // Can't read inputs → return "" so the cache is treated as invalid.
      return '';
    }
  }

  /**
   * Whether a generated Prisma client still matches the schema copy shipped
   * beside it.
   *
   * @param {string} clientEntry - Path to the client's index.js.
   * @returns {boolean} false when the client looks partially written or clobbered.
   */
  function isGeneratedClientSelfConsistent(clientEntry) {
    try {
      const embeddedSchema = path.join(path.dirname(clientEntry), 'schema.prisma');
      if (!fs.existsSync(embeddedSchema)) return false;
      // One second of slack: a single generate writes these back to back.
      return fs.statSync(embeddedSchema).mtimeMs >= fs.statSync(clientEntry).mtimeMs - 1000;
    } catch {
      return false;
    }
  }

  /**
   * True when the previous prepare output is still valid for the current inputs:
   * the stamp matches the current hash AND both generated artifacts exist
   * (a stamp without artifacts is stale and must not short-circuit generation).
   *
   * NOTE: this used to also guard against PROVIDER DRIFT (a postgres client left
   * behind in the shared `node_modules/.prisma/client` by a web-dev launch, which
   * would boot against the desktop's sqlite `file:` URL and throw
   * PrismaClientInitializationError). That's now structurally impossible — the
   * sqlite schema generates to its OWN `generated/prisma-sqlite` folder (see
   * prisma/schema.desktop/_generators.prisma), separate from the postgres
   * backend's `generated/prisma-postgres` — so a concurrently-running postgres
   * dev backend can no longer clobber this client. Only the existence checks
   * remain.
   * @param {string} currentHash
   * @returns {boolean}
   */
  function isPrismaPrepareCacheValid(currentHash) {
    if (!currentHash) return false;
    if (!fs.existsSync(PRISMA_PREPARE_STAMP)) return false;
    try {
      if (fs.readFileSync(PRISMA_PREPARE_STAMP, 'utf8').trim() !== currentHash) {
        return false;
      }
      if (!fs.existsSync(PRISMA_CLIENT_OUTPUT)) return false;
      if (!fs.existsSync(PRISMA_POSTGRES_CLIENT_OUTPUT)) return false;
      if (fs.statSync(SQLITE_INIT_SQL_OUTPUT).size === 0) return false;
      // The stamp fingerprints the INPUT schema, so a client corrupted after the
      // fact stays "valid" forever. On 2026-08-28 a `prisma generate` run from
      // outside dev.js left index.js carrying a `cpuTimeMs` column that exists in
      // neither the schema nor the database; the stamp still matched, generation
      // was skipped on every restart, and every agentExecution read and write
      // failed for hours. A full generate writes the client and its embedded
      // schema copy together, so the copy being OLDER than the client is proof
      // the output was written by something other than a complete generate.
      if (!isGeneratedClientSelfConsistent(PRISMA_CLIENT_OUTPUT)) return false;
      if (!isGeneratedClientSelfConsistent(PRISMA_POSTGRES_CLIENT_OUTPUT)) return false;
    } catch {
      return false;
    }
    return true;
  }

  /**
   * Desktop dev 用 SQLite Prisma Client と初期化SQLを生成
   */
  function syncDatabaseAndGenerateClient() {
    console.log('\nPreparing desktop SQLite database...');
    try {
      fs.mkdirSync(DESKTOP_DATA_DIR, { recursive: true });
    } catch (err) {
      console.error('Failed to create desktop data directory:', err.message);
      throw err;
    }

    // Skip the expensive `prisma generate` when nothing that affects it changed.
    const prepareHash = computePrismaPrepareHash();
    if (isPrismaPrepareCacheValid(prepareHash)) {
      console.log('Schema unchanged — reusing generated Prisma Client (cached).');
      console.log(`Desktop SQLite database: ${DESKTOP_DB_PATH}`);
      return;
    }

    console.log('Generating SQLite Prisma Client and init SQL...');
    try {
      execSync('bun run db:prepare:sqlite', {
        cwd: BACKEND_DIR,
        stdio: 'inherit',
        env: {
          ...process.env,
          RAPITAS_DB_PROVIDER: 'sqlite',
          DATABASE_URL: `file:${DESKTOP_DB_PATH}`,
        },
      });
      // Keep the postgres client in step with the schema even though desktop dev
      // never queries it — the typecheck (and therefore the pre-push hook) reads
      // its types. Offline: `prisma generate` only reads prisma/schema.
      console.log('Generating PostgreSQL Prisma Client (types only)...');
      execSync('bun run db:generate', {
        cwd: BACKEND_DIR,
        stdio: 'inherit',
        env: { ...process.env },
      });
      // Record inputs only after a successful generate so a failed run never
      // leaves a stamp that would wrongly skip the next attempt.
      if (prepareHash) {
        try {
          fs.writeFileSync(PRISMA_PREPARE_STAMP, prepareHash);
        } catch {
          // Non-fatal: a missing stamp just means we regenerate next time.
        }
      }
      console.log(`Desktop SQLite database: ${DESKTOP_DB_PATH}`);
    } catch (err) {
      console.error('Failed to prepare SQLite Prisma Client:', err.message);
      throw err;
    }
  }

  return { syncDatabaseAndGenerateClient };
}

module.exports = { createPrismaPrepare };
