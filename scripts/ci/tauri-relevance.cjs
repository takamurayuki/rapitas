/**
 * tauri-relevance
 *
 * Decides whether a pull request can affect the desktop build, so that
 * `tauri-build.yml` may skip its heavy steps while the job still reports its
 * required check. It does not build anything, and it never decides to skip when
 * it cannot read the change set.
 */
'use strict';

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');

const RELEVANT_PREFIXES = ['rapitas-desktop/', 'rapitas-backend/prisma/'];

// Dependency manifests and lockfiles count wherever they are.
const RELEVANT_BASENAMES = new Set([
  'Cargo.toml',
  'Cargo.lock',
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
]);

// NOTE: Build definitions the workflow reads directly, plus this script, so a
// change that weakens the verdict is itself fully built. Other backend/frontend
// sources are left to the always-full build on pushes to develop/main.
const RELEVANT_FILES = new Set([
  '.github/workflows/tauri-build.yml',
  'scripts/ci/tauri-relevance.cjs',
  'rapitas-backend/index.ts',
  'rapitas-backend/prisma.config.ts',
  'rapitas-backend/scripts/generate-sqlite-init-sql.cjs',
  // required by generate-sqlite-init-sql.cjs
  'rapitas-backend/scripts/generate-sqlite-prisma-schema.cjs',
  'rapitas-frontend/next.config.ts',
  'rapitas-frontend/scripts/prepare-tauri-build.js',
  'rapitas-frontend/pnpm-workspace.yaml',
  'rapitas-frontend/tsconfig.json',
  'rapitas-frontend/postcss.config.mjs',
  'scripts/install-ci-system-deps.sh',
  'tsconfig.base.json',
]);

/**
 * Whether a changed file can affect the desktop build.
 *
 * @param {string} file - Repository-relative path with `/` separators / リポジトリ相対パス
 * @returns {boolean} True when the full build must run / フルビルドが必要なら true
 */
function isRelevant(file) {
  return (
    RELEVANT_FILES.has(file) ||
    RELEVANT_BASENAMES.has(file.slice(file.lastIndexOf('/') + 1)) ||
    RELEVANT_PREFIXES.some((prefix) => file.startsWith(prefix))
  );
}

/**
 * Decide whether the heavy build steps run. Every doubtful case builds.
 *
 * @param {string | undefined} eventName - `GITHUB_EVENT_NAME` / イベント名
 * @param {() => string[]} listFiles - Reads the changed files; may throw / 変更ファイルの取得
 * @returns {{ build: boolean, reason: string }} Verdict and why / 判定と理由
 */
function decide(eventName, listFiles) {
  if (eventName !== 'pull_request') {
    return { build: true, reason: `event ${JSON.stringify(eventName ?? '')} always builds` };
  }
  let files;
  try {
    files = listFiles();
  } catch (error) {
    // Failing the job instead would hold the PR on a transient git problem.
    return { build: true, reason: `could not list changed files: ${error.message}` };
  }
  if (files.length === 0) return { build: true, reason: 'the diff is empty' };
  const match = files.find(isRelevant);
  // JSON.stringify keeps a newline in a file name from forging a log command.
  return match === undefined
    ? { build: false, reason: `none of ${files.length} changed files affects the desktop build` }
    : { build: true, reason: `relevant change: ${JSON.stringify(match)}` };
}

/**
 * List the files a pull request merge commit changes against its base.
 *
 * @param {string} cwd - Checkout directory (needs fetch-depth 2) / チェックアウト先
 * @returns {string[]} Old and new paths of every change / 変更の旧パスと新パス
 * @throws {Error} When HEAD is not a merge commit or git fails / マージコミットでない場合や git の失敗
 */
function listChangedFiles(cwd) {
  const git = (...args) =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 16 * 1024 * 1024,
    });
  // Without a second parent HEAD^1..HEAD is only the last commit, not the PR.
  git('rev-parse', '--verify', 'HEAD^2');
  // --no-renames: a rename must also list the old path. -z: no quoted paths.
  return git('diff', '--name-only', '--no-renames', '-z', 'HEAD^1', 'HEAD')
    .split('\0')
    .filter(Boolean);
}

if (require.main === module) {
  const { build, reason } = decide(process.env.GITHUB_EVENT_NAME, () =>
    listChangedFiles(process.cwd()),
  );
  console.log(`tauri-relevance: build=${build} (${reason})`);
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `build=${build}\n`);
  }
}

module.exports = { isRelevant, decide, listChangedFiles };
