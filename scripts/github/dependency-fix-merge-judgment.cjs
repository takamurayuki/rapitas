/**
 * dependency-fix-merge-judgment
 *
 * Pure rule deciding whether a daily dependency-fix pull request may be merged
 * without a person. Anything that cannot be confirmed is not merged. It performs no
 * IO; dependency-fix-merge.cjs reads GitHub and acts on the decision. The Dependabot
 * rules (dependabot-merge-judgment.cjs) are not touched; only their constants are reused.
 */
'use strict';

const { EXTRA_BLOCKING_CHECKS } = require('./dependabot-merge-judgment.cjs');
const { ALLOWED_PATHS } = require('../security/dependency-fix-scope.cjs');

const BRANCH_PREFIX = 'deps/security-fix-';
const MERGEABLE_STATES = new Set(['clean', 'unstable', 'has_hooks']);

const no = (reason) => ({ merge: false, wait: false, reason });
const wait = (reason) => ({ merge: false, wait: true, reason });
// NOTE: unreadable input is not a refusal on the merits; the runner must fail the job on it.
const unreadable = (reason) => ({ merge: false, wait: false, unreadable: true, reason });

function allowedFile(file) {
  if (file?.status !== 'modified' || typeof file.filename !== 'string') return false;
  return ALLOWED_PATHS.has(file.filename);
}

/** Verdict of the head's check-runs, or null when every blocking check is green. */
function checkVerdict(checkRuns, gates) {
  const entries = Array.isArray(gates?.checks) ? gates.checks : [];
  const namesOf = (mode) => entries.filter((c) => c.mode === mode).map((c) => c.name);
  const required = namesOf('required');
  if (required.length === 0)
    return unreadable('no required check is readable from quality-gates.json');
  const runs = checkRuns?.check_runs;
  if (!Array.isArray(runs) || !(checkRuns.total_count <= runs.length)) {
    return unreadable('the check-run list is unreadable or truncated');
  }
  let pending = null;
  let failed = null;
  for (const name of new Set([...required, ...namesOf('conditional'), ...EXTRA_BLOCKING_CHECKS])) {
    const same = runs.filter((r) => r.name === name && r.app?.slug === 'github-actions');
    if (same.length === 0) {
      if (required.includes(name)) pending = pending || `"${name}" has not reported`;
      continue;
    }
    // A re-run of the same check supersedes the earlier one: only the newest decides.
    const latest = same.reduce((a, b) => ((b.id ?? 0) > (a.id ?? 0) ? b : a));
    // NOTE: a failed or cancelled check is waited on, not refused for good: re-running just
    // that check does not start this workflow again, so the poll must see the new result.
    if (latest.status === 'completed' && latest.conclusion !== 'success') {
      failed = failed || `"${name}" finished with ${latest.conclusion}`;
    }
    if (latest.status !== 'completed') pending = pending || `"${name}" is running`;
  }
  return failed || pending ? wait(failed || pending) : null;
}

/**
 * Decide whether one fix PR may be merged; the first condition that fails decides.
 *
 * @param {{repo:string, pr:object, files:object[], checkRuns:object, gates:object, actor:unknown}} input - REST values and the configured author / REST の値と作成者
 * @returns {{merge:boolean, wait:boolean, unreadable?:boolean, reason:string}} Decision / 判定
 */
function judgeFixPr({ repo, pr, files, checkRuns, gates, actor }) {
  // An empty variable must never equal an empty login: nothing is merged without an author.
  if (typeof actor !== 'string' || actor.trim() === '') return no('DEPENDENCY_FIX_ACTOR is empty');
  if (pr?.user?.login !== actor.trim()) return no('the author is not DEPENDENCY_FIX_ACTOR');
  if (pr.state !== 'open') return no(`the pull request is ${pr.state}`);
  if (pr.draft !== false) return no('the pull request is a draft');
  if (!repo || pr.head?.repo?.full_name !== repo) return no('the head is not in this repository');
  if (!String(pr.head?.ref ?? '').startsWith(BRANCH_PREFIX))
    return no('the head branch name differs');
  if (pr.base?.ref !== 'develop') return no(`targets ${pr.base?.ref}, not develop`);
  if (!Array.isArray(files) || files.length === 0 || files.length !== pr.changed_files) {
    return no('the file list does not match the pull request');
  }
  const bad = files.find((f) => !allowedFile(f));
  if (bad) return no(`${bad?.filename} is not a manifest or lockfile`);
  if (pr.mergeable_state === 'behind' || pr.mergeable_state === 'dirty') {
    return no(`the pull request is ${pr.mergeable_state}`);
  }
  const checks = checkVerdict(checkRuns, gates);
  if (checks) return checks;
  if (!MERGEABLE_STATES.has(pr.mergeable_state)) {
    return wait(`GitHub reports mergeable_state ${pr.mergeable_state}`);
  }
  return {
    merge: true,
    wait: false,
    reason: 'every condition holds and every blocking check is green',
  };
}

module.exports = { judgeFixPr, BRANCH_PREFIX };
