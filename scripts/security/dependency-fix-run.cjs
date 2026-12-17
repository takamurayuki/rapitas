#!/usr/bin/env node
/**
 * dependency-fix-run
 *
 * I/O half of the daily dependency security fix (#1974): collects the audits, bumps
 * what dependency-fix-plan.cjs decided, re-audits, and (in the write job) opens the
 * PR and keeps the tracking issue. Every decision comes from planFromReports; this
 * module never decides on its own. Not responsible for merging (dependency-fix-merge.cjs).
 *
 * Usage: node scripts/security/dependency-fix-run.cjs prepare|publish
 * Env: DEPENDENCY_FIX_OUT (artifact dir), DEPENDENCY_FIX_TOKEN and GITHUB_REPOSITORY (publish).
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { planFromReports, parseAuditText } = require('./dependency-fix-plan.cjs');
const { evaluate } = require('./audit-gate.cjs');
const {
  LABEL,
  TITLE,
  FIX_BRANCH,
  checkDiffAllowed,
  renderIssueBody,
  reconcileIssue,
  openPr,
  realGh,
} = require('./dependency-fix-publish.cjs');
const { ROOT, SCOPES } = require('./dependency-fix-scope.cjs');
const { resetTree, git, applyBump, verifyTrial } = require('./dependency-fix-trial.cjs');

const MAX_ROUNDS = 4;

/** Real process runner; a spawn failure is reported as status null, never thrown. */
function realExec(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, {
    cwd: opts.cwd ?? ROOT,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    env: opts.env ? { ...process.env, ...opts.env } : process.env,
  });
  return { status: r.status, stdout: r.stdout ?? '' };
}

/**
 * Run the three audits the way security-scan.yml does.
 *
 * @param {Function} exec - (cmd, args, {cwd}) => {status, stdout} / 実行関数
 * @returns {{scope:string, format:string, text:string}[]} Raw reports; empty text stays empty / 生の監査結果
 */
function collectReports(exec) {
  // NOTE: audits exit non-zero when they find something, so the status is ignored;
  // an audit that wrote nothing stays empty and fails the plan (scene G).
  return SCOPES.map(({ scope, dir, tool }) => ({
    scope,
    format: tool,
    text: exec(tool, ['audit', '--json'], { cwd: path.join(ROOT, dir) }).stdout,
  }));
}

/**
 * Fail unless the write token is set.
 *
 * @param {Record<string,string|undefined>} env - Environment / 環境変数
 * @returns {string} The token / トークン
 * @throws {Error} When empty, unset or blank / 空の場合
 */
function requireToken(env) {
  const token = (env.DEPENDENCY_FIX_TOKEN ?? '').trim();
  if (!token) {
    throw new Error(
      'DEPENDENCY_FIX_TOKEN が設定されていない — PR も issue も作らない ' +
        '(GITHUB_TOKEN の PR は検査が起動しないため使わない)',
    );
  }
  return token;
}

const keysOf = (bumps) =>
  bumps.flatMap((b) => b.ghsa.map((g) => `${b.scope}|${b.pkg}|${g}`.toUpperCase()));

/** `scope|pkg|ghsa` keys of every high+ finding the audits still report. */
function blockingKeys(reports, exceptions, now) {
  const keys = [];
  for (const r of reports) {
    const p = parseAuditText(r.scope, r.format, r.text);
    if (!p.ok) return null;
    for (const f of evaluate(p.findings, exceptions, now).blocking) {
      keys.push(`${f.scope}|${f.pkg}|${f.ghsa}`.toUpperCase());
    }
  }
  return keys;
}

const failure = (errors) => ({ exitCode: 1, plan: { outcome: 'failure', errors } });

/**
 * Plan, trial-bump, re-audit and write the artifacts (no write token needed).
 *
 * @param {{exec?:Function, now?:Date, exceptions?:object[], out:string, files?:object}} p - Inputs; `files` replaces the file access of the bump / 入力
 * @returns {Promise<{exitCode:number, plan:object}>} Result; plan.json and fix.patch are written only on success / 結果
 */
async function prepare({ exec = realExec, now = new Date(), exceptions, out, files }) {
  try {
    return runPrepare({ exec, now, exceptions, out, files });
  } catch (err) {
    return failure([err instanceof Error ? err.message : String(err)]);
  }
}

function runPrepare({ exec, now, exceptions, out, files }) {
  const exc =
    exceptions ??
    JSON.parse(fs.readFileSync(path.join(ROOT, '.github/audit-exceptions.json'), 'utf8'))
      .exceptions;
  const reports = collectReports(exec);
  const residual = [];
  let plan = planFromReports({ reports, exceptions: exc, now, residual });
  let patch = '';
  for (let round = 0; plan.outcome === 'success' && plan.bumps.length; round++) {
    if (round >= MAX_ROUNDS) return failure(['the trial bump did not converge']);
    resetTree(exec);
    const failed = plan.bumps.filter((b) => !applyBump(b, exec, files));
    if (failed.length) {
      // The one package cannot be raised alone: leave it to the issue (scene C).
      residual.push(...keysOf(failed));
    } else {
      const evicted = verifyTrial(plan, exec);
      if (evicted.length) {
        residual.push(...keysOf(plan.bumps.filter((b) => evicted.includes(b.scope))));
        plan = planFromReports({ reports, exceptions: exc, now, residual });
        continue;
      }
      const still = blockingKeys(collectReports(exec), exc, now);
      if (still === null) return failure(['the audit after the bump was unreadable']);
      const stillSet = new Set(still);
      const left = keysOf(plan.bumps).filter((k) => stillSet.has(k));
      if (!left.length) {
        patch = git(exec, ['diff', '--cached', '--binary']);
        break;
      }
      residual.push(...left); // scene F: it stays vulnerable after the bump
    }
    plan = planFromReports({ reports, exceptions: exc, now, residual });
  }
  if (plan.outcome !== 'success') return failure(plan.errors);
  if (!plan.bumps.length) resetTree(exec);
  // Decision (8): one fixed branch name, so scene E is "that branch has an open PR".
  if (plan.branch) plan = { ...plan, branch: FIX_BRANCH };
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, 'plan.json'), JSON.stringify(plan, null, 2), 'utf8');
  fs.writeFileSync(path.join(out, 'fix.patch'), patch, 'utf8');
  return { exitCode: 0, plan };
}

/**
 * Write job: needs the token; nothing is touched before it is confirmed.
 *
 * @param {{env:Record<string,string|undefined>, exec?:Function, gh?:Function, out:string}} p - Inputs / 入力
 * @returns {Promise<number>} Exit code / 終了コード
 * @throws {Error} When the token is empty or a write fails / トークンが空、または書込失敗
 */
async function publish({ env, exec = realExec, gh, out }) {
  const token = requireToken(env);
  const repo = env.GITHUB_REPOSITORY;
  if (!repo) throw new Error('GITHUB_REPOSITORY is required');
  const call = gh ?? ((args) => realGh(args, token));
  const plan = JSON.parse(fs.readFileSync(path.join(out, 'plan.json'), 'utf8'));
  if (plan.outcome !== 'success') return 1;
  // Independent writes: a failed PR must not keep the issue from being updated, and vice versa.
  const errors = [];
  const attempt = (fn) => {
    try {
      fn();
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  };
  if (plan.createPr) attempt(() => openPr({ plan, out, repo, exec, gh: call, token }));
  attempt(() => reconcileIssue({ repo, plan, gh: call }));
  if (errors.length) throw new Error(errors.join(' / '));
  return 0;
}

async function main(argv, env) {
  const out = path.resolve(env.DEPENDENCY_FIX_OUT || 'dependency-fix-out');
  if (argv[0] === 'prepare') {
    const r = await prepare({ out });
    console.log(
      `dependency-fix: ${JSON.stringify({ ...r.plan, issueRows: r.plan.issueRows?.length })}`,
    );
    return r.exitCode;
  }
  if (argv[0] === 'publish') return publish({ env, out });
  throw new Error('usage: dependency-fix-run.cjs prepare|publish');
}

if (require.main === module) {
  main(process.argv.slice(2), process.env).then(
    (code) => process.exit(code),
    (err) => {
      console.error(`::error::${String(err.message).replace(/[\r\n]+/g, ' ')}`);
      process.exit(1);
    },
  );
}

module.exports = {
  LABEL,
  TITLE,
  FIX_BRANCH,
  collectReports,
  applyBump,
  checkDiffAllowed,
  requireToken,
  prepare,
  publish,
  renderIssueBody,
  reconcileIssue,
};
