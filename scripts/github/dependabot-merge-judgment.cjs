/**
 * dependabot-merge-judgment
 *
 * Pure rules deciding whether a Dependabot pull request may be merged without a
 * person. Anything that cannot be confirmed is not merged. It performs no IO;
 * dependabot-auto-merge.cjs reads GitHub and acts on the decision.
 */
'use strict';

const DEPENDABOT = 'dependabot[bot]';
// `web-flow` is the committer GitHub sets when it signs a commit itself.
const COMMITTERS = new Set(['web-flow', DEPENDABOT]);
const UPDATE_TYPES = new Set(['version-update:semver-patch', 'version-update:semver-minor']);
const MERGEABLE_STATES = new Set(['clean', 'unstable', 'has_hooks']);
/** Advisory in quality-gates.json, but they judge dependency changes, so they block here. */
const EXTRA_BLOCKING_CHECKS = ['Review dependency changes', 'Bun Lockfile Check'];
/** Package directories of .github/dependabot.yml ('' = repository root). */
const MANIFEST_DIRECTORIES = [
  '',
  'rapitas-backend',
  'rapitas-frontend',
  'rapitas-desktop',
  'rapitas-desktop/src-tauri',
];
const MANIFEST_NAMES = new Set([
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'bun.lock',
  'Cargo.toml',
  'Cargo.lock',
]);
const WORKFLOW_FILE = /^\.github\/workflows\/[^/]+\.ya?ml$/;
const USES_LINE = /^[+-]\s*(?:- )?uses:\s+[^\s#]+(?:\s+#.*)?$/;

const decision = (action, reason, notify = false) => ({ action, reason, notify });
const skip = (reason) => decision('skip', reason);

/** Why the commits are not purely Dependabot's, or null. */
function commitProblem(pr, commits) {
  if (!Array.isArray(commits) || commits.length === 0 || commits.length !== pr.commits) {
    return 'the commit list does not match the pull request';
  }
  if (commits[commits.length - 1].sha !== pr.head.sha) {
    return 'the last listed commit is not the head';
  }
  for (const c of commits) {
    if (c.author?.login !== DEPENDABOT) return `commit ${c.sha} is not authored by Dependabot`;
    if (!COMMITTERS.has(c.committer?.login)) return `commit ${c.sha} has another committer`;
    if (c.commit?.verification?.verified !== true) return `commit ${c.sha} is not verified`;
  }
  return null;
}

function allowedFile(file) {
  if (file.status !== 'modified') return false;
  if (WORKFLOW_FILE.test(file.filename)) {
    // GitHub omits `patch` for large diffs; an unseen diff is not allowed.
    if (typeof file.patch !== 'string') return false;
    const changed = file.patch.split('\n').filter((line) => /^[+-]/.test(line));
    return changed.length > 0 && changed.every((line) => USES_LINE.test(line.trimEnd()));
  }
  const slash = file.filename.lastIndexOf('/');
  const directory = slash === -1 ? '' : file.filename.slice(0, slash);
  return (
    MANIFEST_DIRECTORIES.includes(directory) && MANIFEST_NAMES.has(file.filename.slice(slash + 1))
  );
}

function fileProblem(pr, files) {
  if (!Array.isArray(files) || files.length === 0 || files.length !== pr.changed_files) {
    return 'the file list does not match the pull request';
  }
  const bad = files.find((f) => !allowedFile(f));
  return bad ? `${bad.filename} is not a manifest, lockfile or action reference change` : null;
}

const namesARequiredCheck = (gates) =>
  Array.isArray(gates?.checks) && gates.checks.some((c) => c?.mode === 'required');

/**
 * Join the checked-out gate definition with develop's current one. A check that
 * either lists as required or conditional blocks, so an edit made while a run
 * waits can only tighten the decision.
 *
 * @param {object|null} checkedOut - Definition at the base commit / base SHA の定義
 * @param {object|null} current - Definition on develop now / 現在の develop の定義
 * @returns {{ checks: object[] } | null} null when either is unreadable, so
 *   nothing is merged / どちらかが読めなければ null
 */
function combineGates(checkedOut, current) {
  if (!namesARequiredCheck(checkedOut) || !namesARequiredCheck(current)) return null;
  return { checks: [...checkedOut.checks, ...current.checks] };
}

/** Judge the head commit's check-runs against the gate definition. */
function checkVerdict(checkRuns, gates) {
  const entries = Array.isArray(gates?.checks) ? gates.checks : [];
  const namesOf = (mode) => entries.filter((c) => c.mode === mode).map((c) => c.name);
  const required = namesOf('required');
  if (required.length === 0) return skip('no required check is readable from quality-gates.json');
  const runs = checkRuns?.check_runs;
  // A failure could hide in a page that was not returned.
  if (!Array.isArray(runs) || !(checkRuns.total_count <= runs.length)) {
    return skip('the check-run list is unreadable or truncated');
  }
  let pending = null;
  for (const name of new Set([...required, ...namesOf('conditional'), ...EXTRA_BLOCKING_CHECKS])) {
    const same = runs.filter((r) => r.name === name && r.app?.slug === 'github-actions');
    if (same.length === 0) {
      if (required.includes(name)) pending = pending || `"${name}" has not reported`;
      continue;
    }
    const bad = same.find((r) => r.status === 'completed' && r.conclusion !== 'success');
    if (bad) return skip(`"${name}" finished with ${bad.conclusion}`);
    if (same.some((r) => r.status !== 'completed')) pending = pending || `"${name}" is running`;
  }
  return pending ? decision('wait', pending) : null;
}

/**
 * Decide what to do with one pull request, returning the first condition that does not hold.
 *
 * @param {object} input - { repo, eventSha, pr, commits, files, dependencies, checkRuns, gates }
 *   as returned by the REST API and dependabot/fetch-metadata / REST と fetch-metadata の値
 * @returns {{ action: 'merge' | 'wait' | 'skip', reason: string, notify: boolean }}
 *   `notify` asks the supervisor to look at it / 判定と理由、監督への通知の要否
 */
function judge({ repo, eventSha, pr, commits, files, dependencies, checkRuns, gates }) {
  if (pr?.user?.login !== DEPENDABOT || pr.user.type !== 'Bot') {
    return skip('the pull request author is not Dependabot');
  }
  if (pr.state !== 'open') return skip(`the pull request is ${pr.state}`);
  if (pr.draft !== false) return skip('the pull request is a draft');
  if (pr.head?.repo?.full_name !== repo) return skip('the head is not in this repository');
  if (pr.base?.ref !== 'develop') {
    // main changes only by release, and Dependabot security fixes arrive there.
    return decision(
      'skip',
      `targets ${pr.base?.ref}, not develop; it may be a security fix, so a person decides ` +
        'between bringing it into develop and an urgent patch release',
      true,
    );
  }
  if (!eventSha || pr.head.sha !== eventSha) return skip('the head changed since this run started');
  const commitReason = commitProblem(pr, commits);
  if (commitReason) return skip(commitReason);
  if (
    !Array.isArray(dependencies) ||
    dependencies.length === 0 ||
    !dependencies.every((d) => UPDATE_TYPES.has(d?.updateType))
  ) {
    return skip('not every update is a readable patch or minor update');
  }
  const fileReason = fileProblem(pr, files);
  if (fileReason) return skip(fileReason);
  // NOTE: The branch is never updated here: that adds a non-Dependabot commit.
  if (pr.mergeable_state === 'behind' || pr.mergeable_state === 'dirty') {
    return skip(`the pull request is ${pr.mergeable_state}; comment "@dependabot rebase"`);
  }
  const checks = checkVerdict(checkRuns, gates);
  if (checks) return checks;
  if (!MERGEABLE_STATES.has(pr.mergeable_state)) {
    return decision('wait', `GitHub reports mergeable_state ${pr.mergeable_state}`);
  }
  return decision('merge', 'Dependabot patch/minor update with every blocking check green');
}

module.exports = { judge, combineGates, EXTRA_BLOCKING_CHECKS, MANIFEST_DIRECTORIES };
