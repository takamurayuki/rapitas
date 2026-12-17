/**
 * dependency-fix-issue-reconcile.test (#1980)
 *
 * Pins that the tracking issue is found by its label alone, so an edited title
 * neither duplicates the issue nor leaves it open. It does not call GitHub.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const run = require('./dependency-fix-run.cjs');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

/** Builds a gh stub that lists the given labelled issues and records every call. */
function ghStub(listed, calls) {
  return (args) => {
    calls.push(args.join(' '));
    return args[1] === 'list' ? JSON.stringify(listed) : '';
  };
}
const EDITED = [{ number: 7, title: 'Edited by a person' }];
const ROWS = [
  {
    ghsa: 'G',
    pkg: 'p',
    installedVersion: '1.0.0',
    fixedVersion: null,
    scope: 'backend',
    reason: 'r',
  },
];

test('issue reconcile reuses an issue whose title was edited', () => {
  const calls = [];
  const out = run.reconcileIssue({
    repo: 'o/r',
    plan: { issueRows: ROWS, closeIssue: false },
    gh: ghStub(EDITED, calls),
  });
  assert.equal(out, 'updated');
  assert.ok(calls.some((c) => c.startsWith('issue edit 7')));
  assert.ok(!calls.some((c) => c.startsWith('issue create')));
});

test('issue reconcile closes an issue whose title was edited', () => {
  const calls = [];
  const out = run.reconcileIssue({
    repo: 'o/r',
    plan: { issueRows: [], closeIssue: true },
    gh: ghStub(EDITED, calls),
  });
  assert.equal(out, 'closed');
  assert.ok(calls.some((c) => c.startsWith('issue close 7')));
});

test('issue reconcile opens when no labelled issue exists', () => {
  const calls = [];
  const out = run.reconcileIssue({
    repo: 'o/r',
    plan: { issueRows: ROWS, closeIssue: false },
    gh: ghStub([], calls),
  });
  assert.equal(out, 'opened');
  assert.ok(calls.some((c) => c.startsWith('issue create')));
});

test('issue reconcile leaves an edited-title issue when closeIssue is false', () => {
  const calls = [];
  const out = run.reconcileIssue({
    repo: 'o/r',
    plan: { issueRows: [], closeIssue: false },
    gh: ghStub(EDITED, calls),
  });
  assert.equal(out, 'clear');
  assert.ok(!calls.some((c) => c.startsWith('issue close') || c.startsWith('issue edit')));
});

test('issue reconcile uses the first labelled issue', () => {
  const calls = [];
  run.reconcileIssue({
    repo: 'o/r',
    plan: { issueRows: ROWS, closeIssue: false },
    gh: ghStub(
      [
        { number: 9, title: 'a' },
        { number: 3, title: 'b' },
      ],
      calls,
    ),
  });
  assert.ok(calls.some((c) => c.startsWith('issue edit 9')));
  assert.ok(!calls.some((c) => c.startsWith('issue edit 3')));
});

/** Runs the production publish entry (attempt -> reconcileIssue) with a written plan.json. */
async function publishPlan(plan, listed, calls, extraGh) {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'dep-fix-1980-'));
  fs.writeFileSync(path.join(out, 'plan.json'), JSON.stringify({ outcome: 'success', ...plan }));
  const gh = (args) => {
    calls.push(args.join(' '));
    if (extraGh) extraGh(args);
    return args[1] === 'list' ? JSON.stringify(listed) : '';
  };
  const env = { GITHUB_REPOSITORY: 'o/r', DEPENDENCY_FIX_TOKEN: 'x', GH_TOKEN: 'x' };
  try {
    return await run.publish({ env, exec: () => ({ status: 0, stdout: '' }), gh, out });
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
}

test('publish reaches reconcileIssue and reuses an edited-title issue', async () => {
  const calls = [];
  const code = await publishPlan(
    { createPr: false, issueRows: ROWS, closeIssue: false },
    EDITED,
    calls,
  );
  assert.equal(code, 0);
  assert.ok(calls.some((c) => c.startsWith('issue edit 7')));
  assert.ok(!calls.some((c) => c.startsWith('issue create')));
});

test('publish closes an edited-title issue when nothing is left', async () => {
  const calls = [];
  await publishPlan({ createPr: false, issueRows: [], closeIssue: true }, EDITED, calls);
  assert.ok(calls.some((c) => c.startsWith('issue close 7')));
});

test('publish still reconciles the issue when the PR step fails', async () => {
  const calls = [];
  const plan = { createPr: true, branch: 'b', issueRows: ROWS, closeIssue: false };
  await assert.rejects(() =>
    publishPlan(plan, EDITED, calls, (args) => {
      if (args[0] === 'pr') throw new Error('pr list failed');
    }),
  );
  assert.ok(calls.some((c) => c.startsWith('issue edit 7')));
});
