/**
 * dependency-fix-merge.test (#1974)
 *
 * Pins the merge decision for the daily dependency-fix PRs, its runner and
 * dependency-security-fix-merge.yml. GitHub is replaced by an injected `gh` fake.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { parseYaml } = require('../gates/workflow-yaml.cjs');
const { judgeFixPr } = require('../github/dependency-fix-merge-judgment.cjs');
const merge = require('./dependency-fix-merge.cjs');

const ROOT = path.join(__dirname, '..', '..');
const load = () =>
  parseYaml(
    fs.readFileSync(path.join(ROOT, '.github/workflows/dependency-security-fix-merge.yml'), 'utf8'),
  );
const ACTOR = 'fix-bot';
const REPO = 'o/r';
const SHA = 'a'.repeat(40);

const pr = (over = {}) => ({
  number: 5,
  state: 'open',
  draft: false,
  user: { login: ACTOR },
  head: { sha: SHA, ref: 'deps/security-fix-0123456789ab', repo: { full_name: REPO } },
  base: { ref: 'develop' },
  changed_files: 2,
  mergeable_state: 'clean',
  ...over,
});
const files = [
  { filename: 'rapitas-frontend/package.json', status: 'modified' },
  { filename: 'rapitas-frontend/pnpm-lock.yaml', status: 'modified' },
];
const gates = {
  checks: [
    { name: 'Lint', mode: 'required' },
    { name: 'Bun Lockfile Check', mode: 'conditional' },
  ],
};
const run = (name, conclusion = 'success', status = 'completed') => ({
  name,
  status,
  conclusion,
  app: { slug: 'github-actions' },
});
const greenRuns = {
  total_count: 3,
  check_runs: [run('Lint'), run('Bun Lockfile Check'), run('Review dependency changes')],
};
const input = (over = {}) => ({
  repo: REPO,
  pr: pr(),
  files,
  checkRuns: greenRuns,
  gates,
  actor: ACTOR,
  ...over,
});

test('merge judgment lives under scripts/github only', () => {
  assert.ok(
    fs.existsSync(path.join(ROOT, 'scripts', 'github', 'dependency-fix-merge-judgment.cjs')),
  );
  assert.ok(
    !fs.existsSync(path.join(ROOT, 'scripts', 'security', 'dependency-fix-merge-judgment.cjs')),
  );
});

test('merge runner resolves the relocated judgment', () => {
  const src = fs.readFileSync(path.join(__dirname, 'dependency-fix-merge.cjs'), 'utf8');
  assert.match(src, /require\('\.\.\/github\/dependency-fix-merge-judgment\.cjs'\)/);
  assert.equal(typeof merge.main, 'function');
  assert.equal(typeof judgeFixPr, 'function');
});

test('a frontend workspace file is allowed', () => {
  const ws = { filename: 'rapitas-frontend/pnpm-workspace.yaml', status: 'modified' };
  const verdict = judgeFixPr(input({ files: [files[0], ws], pr: pr({ changed_files: 2 }) }));
  assert.equal(verdict.merge, true);
});

test('the happy path merges', () => {
  assert.equal(judgeFixPr(input()).merge, true);
});

test('auto-merge eligibility requires every condition', () => {
  const cases = {
    'another author': { pr: pr({ user: { login: 'someone' } }) },
    'a fork head': {
      pr: pr({ head: { sha: SHA, ref: 'deps/security-fix-x', repo: { full_name: 'f/r' } } }),
    },
    'another branch name': {
      pr: pr({ head: { sha: SHA, ref: 'feature/x', repo: { full_name: REPO } } }),
    },
    'base not develop': { pr: pr({ base: { ref: 'main' } }) },
    draft: { pr: pr({ draft: true }) },
    closed: { pr: pr({ state: 'closed' }) },
    'source file': {
      files: [files[0], { filename: 'rapitas-frontend/src/a.ts', status: 'modified' }],
    },
    'root manifest': {
      files: [files[0], { filename: 'package.json', status: 'modified' }],
    },
    'backend workspace file': {
      files: [files[0], { filename: 'rapitas-backend/pnpm-workspace.yaml', status: 'modified' }],
    },
    'workflow file': {
      files: [files[0], { filename: '.github/workflows/ci.yml', status: 'modified' }],
    },
    'file count mismatch': { files: [files[0]] },
    'added lockfile': { files: [files[0], { ...files[1], status: 'added' }] },
    'dirty branch': { pr: pr({ mergeable_state: 'dirty' }) },
  };
  for (const [label, over] of Object.entries(cases)) {
    assert.equal(judgeFixPr(input(over)).merge, false, label);
  }
});

test('empty actor variable merges nothing', async () => {
  for (const actor of ['', undefined, null, '   ']) {
    assert.equal(
      judgeFixPr(input({ actor, pr: pr({ user: { login: actor ?? '' } }) })).merge,
      false,
    );
  }
  for (const value of ['', undefined, '  ']) {
    const calls = [];
    const gh = (args) => (calls.push(args.join(' ')), '{}');
    const code = await merge.main(
      { GITHUB_REPOSITORY: REPO, PR_NUMBER: '5', DEPENDENCY_FIX_ACTOR: value },
      { gh, gates },
    );
    assert.equal(code, 0);
    assert.deepEqual(calls, []);
  }
});

test('merge waits for green blocking checks', () => {
  const pending = { total_count: 1, check_runs: [run('Lint', null, 'in_progress')] };
  assert.equal(judgeFixPr(input({ checkRuns: pending })).wait, true);
  const red = { total_count: 1, check_runs: [run('Lint', 'failure')] };
  const verdict = judgeFixPr(input({ checkRuns: red }));
  assert.equal(verdict.merge, false);
  assert.equal(verdict.wait, true); // a failed check may be re-run, so it is waited on
  const extra = {
    total_count: 2,
    check_runs: [run('Lint'), run('Review dependency changes', 'failure')],
  };
  assert.equal(judgeFixPr(input({ checkRuns: extra })).merge, false);
  // A re-run that succeeded supersedes the failed run of the same check; the reverse does not.
  const rerun = (first, second) => ({
    total_count: 2,
    check_runs: [
      { ...run('Lint', first), id: 1 },
      { ...run('Lint', second), id: 2 },
    ],
  });
  assert.equal(judgeFixPr(input({ checkRuns: rerun('failure', 'success') })).merge, true);
  assert.equal(judgeFixPr(input({ checkRuns: rerun('success', 'failure') })).merge, false);
  const truncated = { total_count: 5, check_runs: [run('Lint')] };
  assert.equal(judgeFixPr(input({ checkRuns: truncated })).merge, false);
});

const env = { GITHUB_REPOSITORY: REPO, PR_NUMBER: '5', DEPENDENCY_FIX_ACTOR: ACTOR };
function fakeGh({ prValue = pr(), fail, checkRuns = greenRuns } = {}) {
  const calls = [];
  const gh = (args) => {
    calls.push(args.join(' '));
    if (fail && args[1].includes(fail)) throw new Error('boom');
    const url = args[1];
    if (url.endsWith('/files?per_page=100')) return JSON.stringify(files);
    if (url.includes('/check-runs'))
      return JSON.stringify(typeof checkRuns === 'function' ? checkRuns() : checkRuns);
    if (url.includes('quality-gates.json')) {
      return JSON.stringify({ content: Buffer.from(JSON.stringify(gates)).toString('base64') });
    }
    if (url.endsWith('/merge')) return '{}';
    return JSON.stringify(prValue);
  };
  return { gh, calls };
}

test('merge pins the judged head sha', async () => {
  const { gh, calls } = fakeGh();
  const code = await merge.main(env, { gh, gates, wait: () => {} });
  assert.equal(code, 0);
  const merged = calls.filter(
    (c) => c.includes('-X PUT') && c.endsWith(`sha=${SHA} -f merge_method=squash`),
  );
  assert.equal(merged.length, 1);
});

test('unreadable merge input fails without merging', async () => {
  for (const fail of ['/files', '/check-runs', 'pulls/5']) {
    const { gh, calls } = fakeGh({ fail });
    const code = await merge.main(env, { gh, gates, wait: () => {} });
    assert.equal(code, 1, fail);
    assert.ok(!calls.some((c) => c.includes('-X PUT')), fail);
  }
});

// Counterexample table: every way the check-run list can be unreadable.
const UNREADABLE_RUNS = {
  'check_runs is null': { total_count: 1, check_runs: null },
  'check_runs is missing': { total_count: 1 },
  'total_count exceeds the fetched runs': { total_count: 5, check_runs: [run('Lint')] },
  'the whole response is null': null,
};

test('an unreadable check-run list is flagged, never a plain refusal', () => {
  for (const [label, checkRuns] of Object.entries(UNREADABLE_RUNS)) {
    const verdict = judgeFixPr(input({ checkRuns }));
    assert.equal(verdict.merge, false, label);
    assert.equal(verdict.unreadable, true, label);
  }
  // A red check is a genuine refusal, not an unreadable input.
  const red = { total_count: 1, check_runs: [run('Lint', 'failure')] };
  assert.ok(!judgeFixPr(input({ checkRuns: red })).unreadable);
});

test('an unreadable check-run list fails the job without merging', async () => {
  for (const [label, checkRuns] of Object.entries(UNREADABLE_RUNS)) {
    const { gh, calls } = fakeGh({ checkRuns });
    const code = await merge.main(env, { gh, gates, wait: () => {} });
    assert.equal(code, 1, label);
    assert.ok(!calls.some((c) => c.includes('-X PUT')), label);
  }
});

// Counterexample table: a check that fails and is then re-run must let the merge resume.
const RERUN_CASES = {
  'network failure then success': ['failure', 'success'],
  'cancelled then success': ['cancelled', 'success'],
  'timed out then success': ['timed_out', 'success'],
};

test('a re-run of a failed blocking check resumes the merge', async () => {
  for (const [label, [first, second]] of Object.entries(RERUN_CASES)) {
    for (const name of ['Lint', 'Review dependency changes']) {
      const reply = (conclusion) => ({
        total_count: 3,
        check_runs: [
          ...greenRuns.check_runs.filter((r) => r.name !== name),
          { ...run(name, conclusion), id: conclusion === first ? 1 : 2 },
        ],
      });
      let checkRuns = reply(first);
      const { gh, calls } = fakeGh({ checkRuns: () => checkRuns });
      let waits = 0;
      const code = await merge.main(env, {
        gh,
        gates,
        wait: () => {
          waits += 1;
          checkRuns = reply(second); // the re-run finishes while the job is polling
        },
      });
      assert.equal(code, 0, `${label}/${name}`);
      assert.equal(waits, 1, `${label}/${name}`);
      assert.ok(
        calls.some((c) => c.includes('-X PUT')),
        `${label}/${name}`,
      );
    }
  }
});

test('a check that stays failed ends red at the timeout without merging', async () => {
  const bad = {
    total_count: 3,
    check_runs: [run('Lint', 'failure'), ...greenRuns.check_runs.slice(1)],
  };
  const { gh, calls } = fakeGh({ checkRuns: bad });
  let t = 0;
  const code = await merge.main(env, { gh, gates, wait: () => {}, now: () => (t += 60 * 60_000) });
  assert.equal(code, 1);
  assert.ok(!calls.some((c) => c.includes('-X PUT')));
});

test('a rejected judgment ends successfully without merging', async () => {
  const { gh, calls } = fakeGh({ prValue: pr({ user: { login: 'someone' } }) });
  assert.equal(await merge.main(env, { gh, gates, wait: () => {} }), 0);
  assert.ok(!calls.some((c) => c.includes('-X PUT')));
});

test('merge workflow calls the merge runner', () => {
  const steps = load().jobs.merge.steps;
  assert.ok(
    steps.some((s) =>
      String(s.run ?? '').includes('node scripts/security/dependency-fix-merge.cjs'),
    ),
  );
  assert.ok(
    steps.some((s) =>
      String(s.run ?? '').includes('--test scripts/security/dependency-fix-merge.test.cjs'),
    ),
  );
});

test('merge workflow is gated on the actor variable', () => {
  const w = load();
  assert.deepEqual(w.on, {
    pull_request: { types: ['opened', 'synchronize', 'reopened'], branches: ['develop'] },
  });
  const cond = w.jobs.merge.if;
  assert.ok(cond.includes("vars.DEPENDENCY_FIX_ACTOR != ''"));
  assert.ok(cond.includes('github.event.pull_request.user.login == vars.DEPENDENCY_FIX_ACTOR'));
  assert.ok(cond.includes('github.event.pull_request.head.repo.full_name == github.repository'));
  assert.ok(!/github\.(triggering_)?actor/.test(JSON.stringify(w)));
});

test('merge workflow does not check out the PR head', () => {
  const w = load();
  const checkout = w.jobs.merge.steps.find((s) => String(s.uses).startsWith('actions/checkout@'));
  assert.deepEqual(checkout.with, {
    ref: '${{ github.event.pull_request.base.sha }}',
    'persist-credentials': false,
  });
  assert.ok(!JSON.stringify(w).includes('pull_request.head.ref'));
});

test('top-level permissions are read-only for the merge workflow', () => {
  const w = load();
  assert.deepEqual(w.permissions, { contents: 'read' });
  assert.deepEqual(w.jobs.merge.permissions, {
    contents: 'write',
    'pull-requests': 'write',
    checks: 'read',
  });
});
