/**
 * dependency-fix-publish
 *
 * Write half of the daily dependency security fix (#1974): the tracking issue (one,
 * reused), the pull request branch and the diff allow-list. It decides nothing about
 * what to bump; dependency-fix-run.cjs hands it a finished plan.
 */
'use strict';

const path = require('node:path');
const { ALLOWED_PATHS } = require('./dependency-fix-scope.cjs');
const { spawnSync } = require('node:child_process');

const LABEL = 'dependency-security-fix';
// One fixed name, reused every day: a leftover is overwritten and at most one can be orphaned.
const FIX_BRANCH = 'deps/security-fix-daily';
const TITLE = 'Dependency security fixes that need a person';

/**
 * Check that a diff touches manifests and lockfiles only.
 *
 * @param {string[]} files - Changed paths / 変更ファイル
 * @returns {{ok:true}|{ok:false, offending:string[]}} Verdict / 判定
 */
function checkDiffAllowed(files) {
  const offending = files.filter((f) => !ALLOWED_PATHS.has(f));
  return offending.length ? { ok: false, offending } : { ok: true };
}

// NOTE: backslashes are escaped first so an input `\|` cannot cancel the pipe escape.
const cell = (v) =>
  String(v ?? '—')
    .replace(/\\/g, '\\\\')
    .replace(/\|/g, '\\|')
    .replace(/[\r\n]+/g, ' ');

/**
 * Render the tracking issue body as a table.
 *
 * @param {object[]} rows - plan.issueRows / issue に載せる行
 * @returns {string} Markdown / 本文
 */
function renderIssueBody(rows) {
  const lines = rows.map(
    (r) =>
      `| ${[r.ghsa, r.pkg, r.installedVersion, r.fixedVersion, r.scope, r.reason].map(cell).join(' | ')} |`,
  );
  return [
    'The daily dependency security fix could not raise these by itself (another major, no fix, or still vulnerable after the bump).',
    '',
    '| 通知番号 | パッケージ | 入っている版 | 修正版 | scope | 理由 |',
    '| --- | --- | --- | --- | --- | --- |',
    ...lines,
  ].join('\n');
}

/**
 * Open, update or close the single tracking issue (idempotent).
 *
 * @param {{repo:string, plan:{issueRows:object[], closeIssue:boolean}, gh:Function}} p - Inputs / 入力
 * @returns {'opened'|'updated'|'closed'|'clear'} What it did / 実施内容
 */
function reconcileIssue({ repo, plan, gh }) {
  const list = JSON.parse(
    gh([
      'issue',
      'list',
      '--repo',
      repo,
      '--state',
      'open',
      '--label',
      LABEL,
      '--json',
      'number,title',
    ]),
  );
  // NOTE: Identified by LABEL alone — a title match would orphan the issue once a person edits the title.
  const existing = list[0];
  if (!plan.issueRows.length) {
    if (!existing || !plan.closeIssue) return 'clear';
    const reason = ['--reason', 'completed', '--comment', 'Nothing is left that needs a person.'];
    gh(['issue', 'close', String(existing.number), '--repo', repo, ...reason]);
    return 'closed';
  }
  const body = renderIssueBody(plan.issueRows);
  if (existing) {
    gh(['issue', 'edit', String(existing.number), '--repo', repo, '--body', body]);
    return 'updated';
  }
  gh(['issue', 'create', '--repo', repo, '--title', TITLE, '--label', LABEL, '--body', body]);
  return 'opened';
}

/** Git settings that carry the token in the environment, never in argv. */
function authEnv(token) {
  const b64 = Buffer.from(`x-access-token:${token}`).toString('base64');
  console.log(`::add-mask::${b64}`);
  return {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${b64}`,
  };
}

/**
 * Apply the patch on a fresh branch, push it and open the PR (scenes B and E).
 *
 * @param {{plan:object, out:string, repo:string, exec:Function, gh:Function, token:string}} p - Inputs / 入力
 * @returns {string} 'created' or 'duplicate' / 結果
 */
function openPr({ plan, out, repo, exec, gh, token }) {
  const open = JSON.parse(
    gh([
      'pr',
      'list',
      '--repo',
      repo,
      '--state',
      'open',
      '--base',
      'develop',
      '--head',
      FIX_BRANCH,
      '--limit',
      '1000',
      '--json',
      'headRefName',
    ]),
  );
  if (open.some((p) => p.headRefName === FIX_BRANCH)) return 'duplicate';
  const env = authEnv(token);
  const git = (...args) => {
    const r = exec('git', args, { env });
    if (r.status !== 0) throw new Error(`git ${args[0]} failed`);
    return r;
  };
  // An orphan from a run that died after the push: same name, same content, so replace it.
  if (exec('git', ['ls-remote', '--heads', 'origin', FIX_BRANCH], { env }).stdout.trim()) {
    git('push', 'origin', '--delete', FIX_BRANCH);
  }
  git('checkout', '-b', FIX_BRANCH);
  git('apply', path.join(out, 'fix.patch'));
  // NOTE: stage first: a plain `git diff` does not list files the patch created.
  git('add', '-A');
  const names = git('diff', '--cached', '--name-only').stdout.split('\n').filter(Boolean);
  const verdict = checkDiffAllowed(names);
  if (!verdict.ok) throw new Error(`the patch touches ${verdict.offending.join(', ')}`);
  git(
    '-c',
    'user.name=dependency-security-fix',
    '-c',
    'user.email=noreply@users.noreply.github.com',
    'commit',
    '-m',
    `fix(deps): raise ${plan.bumps.length} package(s) past high-severity advisories`,
  );
  git('push', 'origin', FIX_BRANCH);
  const list = plan.bumps.map(
    (b) =>
      `- ${b.scope}: ${b.pkg} ${b.installedVersion} -> ^${b.minVersion} (${b.ghsa.join(', ')})`,
  );
  gh([
    'pr',
    'create',
    '--repo',
    repo,
    '--base',
    'develop',
    '--head',
    FIX_BRANCH,
    '--title',
    `fix(deps): security updates within the same major (${plan.bumps.length})`,
    '--body',
    [
      'Daily dependency security fix.',
      '',
      // NOTE: a schedule runs the workflow definition on main, so the daily run starts only after a release.
      'The daily run starts only after this workflow reaches main by a release; the PR targets develop.',
      '',
      ...list,
    ].join('\n'),
  ]);
  return 'created';
}

/** Real `gh`; throws on a non-zero exit so a failed write never looks like success. */
function realGh(args, token) {
  const r = spawnSync('gh', args, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: token ? { ...process.env, GH_TOKEN: token } : process.env,
  });
  if (r.status !== 0) throw new Error(`gh ${args.slice(0, 2).join(' ')} failed: ${r.stderr}`);
  return r.stdout;
}

module.exports = {
  FIX_BRANCH,
  realGh,
  LABEL,
  TITLE,
  checkDiffAllowed,
  renderIssueBody,
  reconcileIssue,
  openPr,
};
