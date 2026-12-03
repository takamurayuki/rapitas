/**
 * auto-merge-required-workflows-check-runs test
 *
 * Pins the pure rules behind the check-runs fallback and the dispatchability
 * check (task 1730). Reads committed repo files only.
 */
import { describe, it, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  allRequiredSucceeded,
  hasWorkflowDispatch,
  parseCheckRuns,
  readWorkflowCheckNames,
} from './auto-merge-required-workflows-check-runs';

const run = {
  name: 'Lint Code',
  status: 'completed',
  conclusion: 'success',
  app: { slug: 'github-actions' },
};

describe('parseCheckRuns', () => {
  it('returns the check-runs of a complete page, including an empty one', () => {
    expect(parseCheckRuns(JSON.stringify({ total_count: 1, check_runs: [run] }))).toEqual([run]);
    expect(parseCheckRuns('{"total_count":0,"check_runs":[]}')).toEqual([]);
  });
  it('is null for a truncated page', () => {
    expect(parseCheckRuns(JSON.stringify({ total_count: 2, check_runs: [run] }))).toBeNull();
  });
  it('is null for broken JSON or an unexpected shape', () => {
    for (const stdout of [
      '',
      '{',
      'null',
      '[]',
      '{"message":"Not Found"}',
      '{"check_runs":[]}',
      '{"total_count":1,"check_runs":[null]}',
      '{"total_count":1,"check_runs":[{"status":"completed"}]}',
    ]) {
      expect(parseCheckRuns(stdout)).toBeNull();
    }
  });
});

describe('allRequiredSucceeded', () => {
  it('needs at least one required name', () => {
    expect(allRequiredSucceeded([run], [])).toBe(false);
  });
  it('needs every required name to be present and green', () => {
    expect(allRequiredSucceeded([run], ['Lint Code'])).toBe(true);
    expect(allRequiredSucceeded([run], ['Lint Code', 'Test Backend'])).toBe(false);
    expect(allRequiredSucceeded([], ['Lint Code'])).toBe(false);
    expect(allRequiredSucceeded([{ ...run, app: null }], ['Lint Code'])).toBe(false);
  });
});

describe('readWorkflowCheckNames', () => {
  it('returns the eight required test-lint.yml names from the real gates file', () => {
    const names = readWorkflowCheckNames('test-lint.yml');
    for (const name of [
      'Lint Code',
      'Check Frontend',
      'Check Rust Code',
      'Check Rust Code (Windows)',
      'Test Backend',
      'Test SQLite Compatible Suite',
      'Route Regression',
      'Frozen Install Verification',
    ]) {
      expect(names).toContain(name);
    }
  });
  it('is empty when the gates file cannot be read or has no checks', () => {
    expect(readWorkflowCheckNames('test-lint.yml', '/no/such/gates.json')).toEqual([]);
    const notGates = resolve(import.meta.dir, '../../package.json');
    expect(readWorkflowCheckNames('test-lint.yml', notGates)).toEqual([]);
  });
});

describe('hasWorkflowDispatch', () => {
  it('detects the trigger in block, list, flow and scalar forms', () => {
    for (const yaml of [
      'on:\n  push:\n  workflow_dispatch:\n',
      'on:\r\n  push:\r\n    branches: [main]\r\n  workflow_dispatch:\r\n',
      '"on":\n  workflow_dispatch: {}\n',
      'on:\n  - push\n  - workflow_dispatch\n',
      'on:\n- push\n- workflow_dispatch\n',
      'on: [push, workflow_dispatch]\n',
      'on: workflow_dispatch\n',
      'on: # triggers\n\n  # manual\n  workflow_dispatch: # run by hand\n',
    ]) {
      expect(hasWorkflowDispatch(yaml)).toBe(true);
    }
  });
  it('ignores the word in comments, nested keys, jobs, and files without `on`', () => {
    for (const yaml of [
      '',
      'name: x\n',
      'on:\n  push:\n  # workflow_dispatch:\n',
      'on: push # workflow_dispatch\n',
      'on:\n  push:\n    branches:\n      - workflow_dispatch\n',
      'on:\n  push:\njobs:\n  workflow_dispatch:\n    runs-on: ubuntu-latest\n',
    ]) {
      expect(hasWorkflowDispatch(yaml)).toBe(false);
    }
  });
  // The first five rows are the ones the re-plan was requested with; a value nested
  // under a trigger must never read as the trigger itself.
  it.each<[string, boolean]>([
    ['on: {push: {branches: [workflow_dispatch]}}', false],
    ["on: {pull_request: {paths: ['workflow_dispatch/**']}}", false],
    ["on: {push: {tags: ['workflow_dispatch']}}", false],
    ['on: [push, workflow_dispatch]', true],
    ['on: workflow_dispatch', true],
    ['on: "workflow_dispatch"', true],
    ["on: ['push', 'workflow_dispatch']", true],
    ['on: {push: {}, workflow_dispatch: {}}', true],
    ['on: {"workflow_dispatch":{}}', true],
    ['on: {workflow_dispatch: , push: {}}', true],
    ['on: {push: {paths: ["src/**"]}, workflow_dispatch: {}}', true],
    ['on: {push: {branches: [workflow_dispatch]}} # note', false],
    ['on: {push: {paths: workflow_dispatch}, pull_request: {tags: [workflow_dispatch]}}', false],
    ['on: {push: {workflow_dispatch: x}}', false],
    ['on: [push, [workflow_dispatch]]', false],
    ['on: ["a, workflow_dispatch"]', false],
    ['on: {push: "x, workflow_dispatch: y"}', false],
    ['on: {workflow_dispatch}', false],
    ['on: {workflow_dispatch:x}', false],
    ['on: [workflow_dispatch: x]', false],
    ['on: [push, workflow_dispatch', false],
    ['on: [push,\n  workflow_dispatch]', false],
    ['on: [\'workflow_dispatch"]', false],
    ['on: [workflow_dispatch}', false],
    ['on: [workflow_dispatch] x', false],
    ['on: ["push" x, workflow_dispatch]', false],
    ['on: ["pu\\"sh", workflow_dispatch]', false],
    ['on: [&a push, workflow_dispatch]', false],
    ['on: {push: *a, workflow_dispatch: {}}', false],
    ['on: !x workflow_dispatch', false],
    ['on: |\n  workflow_dispatch', false],
    ['on: > workflow_dispatch', false],
    ['on: []', false],
    ['on: {}', false],
    ['on:workflow_dispatch', false],
    ['on:\n  push:\n  - workflow_dispatch\n', false],
    ['on:\n  push:\n    paths:\n      - workflow_dispatch\n', false],
    ['on:\n  workflow_dispatch\n', false],
    ['on:\n  workflow_dispatch:x\n', false],
    ['on:\n  - workflow_dispatch: x\n', false],
    ['on:\n  - \'workflow_dispatch"\n', false],
    ['on:\n  [workflow_dispatch]\n', false],
    ['on:\n  {workflow_dispatch: {}}\n', false],
    ["on:\n  - 'workflow_dispatch'\n", true],
    ['on:\n  "workflow_dispatch":\n', true],
  ])('reads %j as %p', (yaml, expected) => {
    expect(hasWorkflowDispatch(yaml)).toBe(expected);
  });

  it('matches the committed workflows', () => {
    const read = (file: string): string =>
      readFileSync(resolve(import.meta.dir, '../../../.github/workflows', file), 'utf8');
    expect(hasWorkflowDispatch(read('file-size.yml'))).toBe(true);
    expect(hasWorkflowDispatch(read('test-lint.yml'))).toBe(false);
  });
});
