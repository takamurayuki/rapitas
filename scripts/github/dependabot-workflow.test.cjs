/**
 * dependabot-workflow.test
 *
 * Pins the triggers and permissions of dependabot-auto-merge.yml by reading the
 * YAML. It does not run actionlint or zizmor.
 */
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { parseYaml } = require('../gates/workflow-yaml.cjs');

const file = path.join(__dirname, '..', '..', '.github', 'workflows', 'dependabot-auto-merge.yml');
const load = () => parseYaml(fs.readFileSync(file, 'utf8'));
const steps = () => load().jobs['auto-merge'].steps;
const stepUsing = (action) => steps().find((s) => String(s.uses).startsWith(`${action}@`));

test('runs only on pull_request to develop or main', () => {
  assert.deepEqual(load().on, {
    pull_request: {
      types: ['opened', 'synchronize', 'reopened'],
      branches: ['develop', 'main'],
    },
  });
});

test('top-level permissions are read only and writes are scoped to the one job', () => {
  const workflow = load();
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  assert.deepEqual(Object.keys(workflow.jobs), ['auto-merge']);
  assert.deepEqual(workflow.jobs['auto-merge'].permissions, {
    contents: 'write',
    'pull-requests': 'write',
    checks: 'read',
  });
});

test('checks out the base commit without persisting the token', () => {
  assert.deepEqual(stepUsing('actions/checkout').with, {
    ref: '${{ github.event.pull_request.base.sha }}',
    'persist-credentials': false,
  });
  assert.ok(!JSON.stringify(load()).includes('pull_request.head.ref'));
});

test('judges the author by the PR, never by github.actor', () => {
  const workflow = load();
  assert.equal(
    workflow.jobs['auto-merge'].if,
    "github.event.pull_request.user.login == 'dependabot[bot]' && " +
      'github.event.pull_request.head.repo.full_name == github.repository',
  );
  assert.ok(!/github\.(triggering_)?actor/.test(JSON.stringify(workflow)));
});

test('passes the fetch-metadata result and the event head to the runner', () => {
  const metadata = stepUsing('dependabot/fetch-metadata');
  assert.equal(metadata.id, 'metadata');
  assert.equal(metadata.with, undefined);
  const runner = steps().find((s) => s.run === 'node scripts/github/dependabot-auto-merge.cjs');
  assert.deepEqual(runner.env, {
    GH_TOKEN: '${{ github.token }}',
    PR_NUMBER: '${{ github.event.pull_request.number }}',
    EVENT_HEAD_SHA: '${{ github.event.pull_request.head.sha }}',
    UPDATED_DEPENDENCIES_JSON: '${{ steps.metadata.outputs.updated-dependencies-json }}',
  });
});

test('every action is pinned to a commit and no step can hide a failure', () => {
  for (const step of steps()) {
    if (step.uses) assert.match(step.uses, /@[0-9a-f]{40}$/);
    if (step.run) assert.ok(!step.run.includes('${{'), step.run);
    assert.equal(step['continue-on-error'], undefined);
  }
});

test('one run per pull request, and the job outlives the internal wait', () => {
  const workflow = load();
  assert.deepEqual(workflow.concurrency, {
    group: 'dependabot-auto-merge-${{ github.event.pull_request.number }}',
    'cancel-in-progress': true,
  });
  assert.equal(workflow.jobs['auto-merge']['timeout-minutes'], '120');
  assert.equal(workflow.jobs['auto-merge'].name, 'Merge Dependabot update');
});
