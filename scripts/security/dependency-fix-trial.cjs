/**
 * dependency-fix-trial
 *
 * Applies one planned bump in the working tree and checks the result (restore, frozen
 * install, file allow-list, "only the bumped packages moved"). Decides nothing about what
 * to bump; every process call goes through the injected `exec`.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { checkDiffAllowed } = require('./dependency-fix-publish.cjs');
const { ROOT, SCOPES, unrelatedChanges, raiseOverride } = require('./dependency-fix-scope.cjs');

const PKG_NAME = /^(@[a-z0-9~._-]+\/)?[a-z0-9~._-]+$/i;
const VERSION = /^\d+\.\d+\.\d+$/;
const realFiles = {
  read: (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null),
  write: (p, text) => fs.writeFileSync(p, text, 'utf8'),
};

/** Restore the tree; a failed restore must stop the run, never leave a stale bump behind. */
function resetTree(exec) {
  for (const args of [
    ['reset', '-q', '--hard'],
    ['clean', '-fdq'],
  ]) {
    if (exec('git', args).status !== 0) {
      throw new Error(`git ${args[0]} failed: the working tree could not be restored`);
    }
  }
}

/** Run a git command whose output is trusted; a failure stops the run. */
function git(exec, args) {
  const r = exec('git', args);
  if (r.status !== 0) throw new Error(`git ${args[0]} failed`);
  return r.stdout;
}

/**
 * Bump one package within its major, lockfile only, never running lifecycle scripts.
 *
 * @param {{scope:string, pkg:string, minVersion:string}} bump - Bump / 更新対象
 * @param {Function} exec - Runner / 実行関数
 * @param {{read:Function, write:Function}} [files] - File access, injectable / ファイル操作
 * @returns {boolean} Whether the update command succeeded / 成功したか
 */
function applyBump(bump, exec, files = realFiles) {
  const target = SCOPES.find((s) => s.scope === bump.scope);
  // Names and versions come from advisory data: refuse anything that is not a plain package spec.
  if (!target || !PKG_NAME.test(bump.pkg) || !VERSION.test(bump.minVersion)) return false;
  const cwd = path.join(ROOT, target.dir);
  if (target.tool === 'pnpm') {
    // The floor in `overrides` lives beside package.json; raise it first or --frozen-lockfile fails.
    const file = path.join(cwd, 'pnpm-workspace.yaml');
    const text = files.read(file);
    const raised = text === null ? text : raiseOverride(text, bump.pkg, bump.minVersion);
    if (raised !== text) files.write(file, raised);
  }
  const spec = `${bump.pkg}@^${bump.minVersion}`;
  const args =
    target.tool === 'pnpm'
      ? ['update', spec, '--depth', 'Infinity', '--lockfile-only', '--ignore-scripts']
      : ['update', spec, '--ignore-scripts'];
  return exec(target.tool, args, { cwd }).status === 0;
}

const scopeOfFile = (file) => SCOPES.find((s) => file.startsWith(`${s.dir}/`))?.scope ?? null;

/**
 * Check the applied bumps: the lockfile still installs frozen, only allowed files changed
 * and nothing but the bumped packages moved.
 *
 * @param {{bumps:object[]}} plan - Plan whose bumps are applied / 適用済みの計画
 * @param {Function} exec - Runner / 実行関数
 * @returns {string[]} Scopes to leave to the issue instead of the PR; every bumped scope when
 *   a change lands in a scope without a bump / issue に回す scope（更新の無い scope に変更があれば全件）
 * @throws {Error} When git cannot list the changes / 変更一覧を読めない場合
 */
function verifyTrial(plan, exec) {
  const evict = new Set();
  const scopes = [...new Set(plan.bumps.map((b) => b.scope))];
  for (const scope of scopes) {
    const { dir, tool } = SCOPES.find((s) => s.scope === scope);
    // NOTE: a bump that no longer installs from its own lockfile would break every later CI run.
    const cwd = path.join(ROOT, dir);
    const install = exec(tool, ['install', '--frozen-lockfile', '--ignore-scripts'], { cwd });
    if (install.status !== 0) evict.add(scope);
  }
  // NOTE: stage first: a plain `git diff` does not list files a bump created.
  git(exec, ['add', '-A']);
  const names = git(exec, ['diff', '--cached', '--name-only']).split('\n').filter(Boolean);
  const verdict = checkDiffAllowed(names);
  if (!verdict.ok) {
    for (const f of verdict.offending) {
      const scope = scopeOfFile(f);
      if (scope) evict.add(scope);
      else scopes.forEach((s) => evict.add(s)); // cannot tell whose bump wrote it
    }
  }
  for (const file of names) {
    const scope = scopeOfFile(file);
    if (!scope || evict.has(scope)) continue;
    // ls-tree succeeds with no output for a path HEAD does not have (a new file); any
    // failure is a read error, never proof that the baseline is absent.
    const tree = exec('git', ['ls-tree', 'HEAD', '--', file]);
    const known = tree.status === 0 && tree.stdout.trim() !== '';
    const was = known ? exec('git', ['show', `HEAD:${file}`]) : { status: tree.status, stdout: '' };
    const now = exec('git', ['show', `:${file}`]);
    if (was.status !== 0 || now.status !== 0) {
      evict.add(scope);
      continue;
    }
    const allowed = new Set(plan.bumps.filter((b) => b.scope === scope).map((b) => b.pkg));
    if (unrelatedChanges({ file, before: was.stdout, after: now.stdout, allowed }).length) {
      evict.add(scope);
    }
  }
  // NOTE: a scope without a bump cannot be evicted, so returning it alone would replan the
  // same bumps until MAX_ROUNDS. Whoever wrote there is unknown: leave every bump to the issue.
  return [...evict].some((s) => !scopes.includes(s)) ? scopes : [...evict];
}

module.exports = { resetTree, git, applyBump, verifyTrial };
