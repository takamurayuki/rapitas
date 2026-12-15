/**
 * dependabot-auto-merge
 *
 * Reads one pull request with `gh`, waits for its blocking checks, merges it and
 * reports the outcome. The rules live in dependabot-merge-judgment.cjs; this
 * module never decides on its own and never updates the branch.
 *
 * Usage (CI): node scripts/github/dependabot-auto-merge.cjs
 * Env: GITHUB_REPOSITORY, PR_NUMBER, EVENT_HEAD_SHA, UPDATED_DEPENDENCIES_JSON,
 * GITHUB_STEP_SUMMARY, GH_TOKEN.
 */
'use strict';

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { judge, combineGates } = require('./dependabot-merge-judgment.cjs');
const { retryingGh } = require('./close-linked-issues.cjs');

const INTERVAL_MS = 60_000;
// Stays under the job's timeout-minutes (120) so the run ends with a reason.
const TIMEOUT_MS = 105 * 60_000;

/** Everything the judgment needs, read fresh. Throws when any read fails. */
function readSnapshot({ repo, number, gh }) {
  const get = (url) => JSON.parse(gh(['api', url]));
  const pr = get(`repos/${repo}/pulls/${number}`);
  // The checkout is fixed at the base commit; develop's gates can change during the wait.
  const gatesFile = get(`repos/${repo}/contents/.github/quality-gates.json?ref=develop`);
  return {
    currentGates: readJson(() => Buffer.from(gatesFile.content, 'base64').toString('utf8')),
    pr,
    // NOTE: A PR with over 100 commits or files cannot match its counts and is skipped.
    commits: get(`repos/${repo}/pulls/${number}/commits?per_page=100`),
    files: get(`repos/${repo}/pulls/${number}/files?per_page=100`),
    checkRuns: get(`repos/${repo}/commits/${pr.head.sha}/check-runs?per_page=100`),
  };
}

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Judge, wait while checks are pending, and merge the judged head.
 *
 * @param {object} opts - { repo, number, eventSha, dependencies, gates, gh, mergeGh?, wait?,
 *   now?, timeoutMs?, intervalMs? } / 対象 PR と注入する実行関数
 * @returns {{ action: 'merged' | 'merge-failed' | 'skip', reason: string, notify: boolean }}
 *   The outcome / 結果
 * @throws {Error} When GitHub cannot be read; nothing is merged then / 読み取りに失敗した場合
 */
function autoMerge(opts) {
  const { repo, number, eventSha, dependencies, gates, gh, mergeGh = gh } = opts;
  const { wait = sleepSync, now = Date.now } = opts;
  const { timeoutMs = TIMEOUT_MS, intervalMs = INTERVAL_MS } = opts;
  const evaluate = () => {
    const { currentGates, ...snapshot } = readSnapshot({ repo, number, gh });
    const combined = combineGates(gates, currentGates);
    return judge({ repo, eventSha, dependencies, gates: combined, ...snapshot });
  };

  const started = now();
  for (;;) {
    let result = evaluate();
    // Read again right before merging: base, head and checks may have moved.
    if (result.action === 'merge') result = evaluate();
    if (result.action === 'skip') return result;
    if (result.action === 'merge') break;
    if (now() - started >= timeoutMs) {
      return { action: 'skip', reason: `timed out waiting: ${result.reason}`, notify: false };
    }
    wait(intervalMs);
  }

  try {
    // NOTE: `sha` makes GitHub refuse if the head moved. Never retried: a refusal is an answer.
    mergeGh([
      'api',
      '-X',
      'PUT',
      `repos/${repo}/pulls/${number}/merge`,
      '-f',
      `sha=${eventSha}`,
      '-f',
      'merge_method=squash',
    ]);
  } catch (err) {
    const detail = `${err.message} ${err.stderr || ''}`.trim();
    return { action: 'merge-failed', reason: `GitHub refused the merge: ${detail}`, notify: true };
  }
  return { action: 'merged', reason: `merged ${eventSha}`, notify: false };
}

/**
 * Print the outcome as an annotation and a job summary line.
 *
 * @param {{ action: string, reason: string, notify: boolean }} result - autoMerge result / 結果
 * @param {string} number - Pull request number / PR 番号
 * @param {{ log: (line: string) => void, summarize: (text: string) => void }} out - Sinks / 出力先
 */
function report(result, number, { log, summarize }) {
  // Check names and API errors are external text: one line, so no injected workflow command.
  const text = `Dependabot PR #${number}: ${result.action} - ${result.reason}`.replace(
    /[\r\n]+/g,
    ' ',
  );
  const level = result.action === 'merge-failed' ? 'error' : result.notify ? 'warning' : 'notice';
  log(`::${level}::${text.replace(/%/g, '%25')}`);
  summarize(`${text}\n`);
}

/** Parse what `read` returns, or null so the judgment refuses to merge. */
function readJson(read) {
  try {
    return JSON.parse(read());
  } catch {
    return null;
  }
}

function main() {
  const { GITHUB_REPOSITORY: repo, PR_NUMBER: number, GITHUB_STEP_SUMMARY } = process.env;
  if (!repo || !/^\d+$/.test(number || '')) {
    throw new Error('GITHUB_REPOSITORY and a numeric PR_NUMBER are required');
  }
  // maxBuffer: lockfile patches exceed execFileSync's 1 MB default.
  const realGh = (args) =>
    execFileSync('gh', args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 64 * 1024 * 1024,
    });
  const gatesFile = path.join(__dirname, '..', '..', '.github', 'quality-gates.json');
  const result = autoMerge({
    repo,
    number,
    eventSha: process.env.EVENT_HEAD_SHA,
    dependencies: readJson(() => process.env.UPDATED_DEPENDENCIES_JSON),
    // The checkout is the base commit, so a pull request cannot edit its own gates.
    gates: readJson(() => fs.readFileSync(gatesFile, 'utf8')),
    gh: retryingGh(realGh),
    mergeGh: realGh,
  });
  report(result, number, {
    log: console.log,
    summarize: (text) => {
      if (GITHUB_STEP_SUMMARY) fs.appendFileSync(GITHUB_STEP_SUMMARY, text);
    },
  });
  if (result.action === 'merge-failed') process.exitCode = 1;
}

if (require.main === module) main();

module.exports = { autoMerge, report, readJson };
