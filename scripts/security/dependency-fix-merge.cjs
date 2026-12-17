#!/usr/bin/env node
/**
 * dependency-fix-merge
 *
 * Reads one daily dependency-fix pull request with `gh`, waits for its blocking
 * checks and squash-merges the judged head. The rule is dependency-fix-merge-judgment.cjs;
 * this module never decides on its own. With DEPENDENCY_FIX_ACTOR empty it makes no call at all.
 *
 * Env: GITHUB_REPOSITORY, PR_NUMBER, DEPENDENCY_FIX_ACTOR, GH_TOKEN.
 */
'use strict';

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { judgeFixPr } = require('../github/dependency-fix-merge-judgment.cjs');
const { combineGates } = require('../github/dependabot-merge-judgment.cjs');

const INTERVAL_MS = 60_000;
const TIMEOUT_MS = 105 * 60_000; // under the job's timeout-minutes (120)

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function parseGates(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Everything the judgment needs, read fresh; throws when any read fails. */
function readSnapshot({ repo, number, gh }) {
  const get = (url) => JSON.parse(gh(['api', url]));
  const pr = get(`repos/${repo}/pulls/${number}`);
  const gatesFile = get(`repos/${repo}/contents/.github/quality-gates.json?ref=develop`);
  return {
    pr,
    currentGates: parseGates(Buffer.from(gatesFile.content, 'base64').toString('utf8')),
    files: get(`repos/${repo}/pulls/${number}/files?per_page=100`),
    checkRuns: get(`repos/${repo}/commits/${pr.head.sha}/check-runs?per_page=100`),
  };
}

/**
 * Judge, wait while checks are pending, and merge the judged head.
 *
 * @param {Record<string,string|undefined>} env - Environment / 環境変数
 * @param {{gh:Function, gates:object|null, wait?:Function, now?:Function}} deps - Injected IO / 注入する入出力
 * @returns {Promise<number>} Exit code: 0 for merged or refused, 1 when GitHub could not be read or no verdict came before the timeout / 終了コード
 */
async function main(env, deps) {
  const actor = (env.DEPENDENCY_FIX_ACTOR ?? '').trim();
  if (!actor) {
    console.log('DEPENDENCY_FIX_ACTOR is empty: nothing is merged');
    return 0;
  }
  const { GITHUB_REPOSITORY: repo, PR_NUMBER: number } = env;
  if (!repo || !/^\d+$/.test(number || '')) {
    console.error('GITHUB_REPOSITORY and a numeric PR_NUMBER are required');
    return 1;
  }
  const { gh, gates, wait = sleepSync, now = Date.now } = deps;
  const evaluate = () => {
    const { currentGates, ...snapshot } = readSnapshot({ repo, number, gh });
    // A gate definition that cannot be read yields null, which judgeFixPr refuses.
    return {
      snapshot,
      verdict: judgeFixPr({ repo, actor, gates: combineGates(gates, currentGates), ...snapshot }),
    };
  };
  try {
    const started = now();
    let current = evaluate();
    for (;;) {
      // Read again right before merging: head and checks may have moved.
      if (current.verdict.merge) current = evaluate();
      if (current.verdict.merge) break;
      // An unreadable check list is a failure to look, not a verdict: fail the job.
      if (current.verdict.unreadable) throw new Error(current.verdict.reason);
      if (!current.verdict.wait) {
        console.log(`::notice::PR #${number} not merged: ${current.verdict.reason}`);
        return 0;
      }
      if (now() - started >= TIMEOUT_MS) {
        console.error(`::error::PR #${number} not merged: timed out: ${current.verdict.reason}`);
        // A timeout is a failure to reach a verdict, so the job is red and can be re-run.
        return 1;
      }
      wait(INTERVAL_MS);
      current = evaluate();
    }
    // NOTE: `sha` makes GitHub refuse if the head moved after the judgment.
    const sha = current.snapshot.pr.head.sha;
    gh([
      'api',
      '-X',
      'PUT',
      `repos/${repo}/pulls/${number}/merge`,
      '-f',
      `sha=${sha}`,
      '-f',
      'merge_method=squash',
    ]);
    console.log(`::notice::PR #${number} merged at ${sha}`);
    return 0;
  } catch (err) {
    console.error(`::error::${String(err.message).replace(/[\r\n]+/g, ' ')}`);
    return 1;
  }
}

if (require.main === module) {
  const gh = (args) =>
    execFileSync('gh', args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 64 * 1024 * 1024,
    });
  // The checkout is the base commit, so a pull request cannot edit its own gates.
  const gatesPath = path.join(__dirname, '..', '..', '.github', 'quality-gates.json');
  const gates = parseGates(fs.readFileSync(gatesPath, 'utf8'));
  main(process.env, { gh, gates }).then((code) => process.exit(code));
}

module.exports = { main };
