'use strict';
/**
 * primary-guard-hook.lockfile.test
 *
 * Pins the lockfile edit procedure carried by the package_install denial (task 2139):
 * the reason names a way to bump a version, and the guard itself is not relaxed.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { decision, classify } = require('./primary-guard-hook.cjs');

const PRIMARY = 'C:\\Projects\\rapitas';
const WT = 'C:\\Projects\\rapitas\\.worktrees\\task-907-9f54f7f2';
// guardRepoRoot pinned so the fixture paths do not depend on where this checkout lives (#1367).
const ctx = {
  primaryRoot: PRIMARY,
  projectDir: WT,
  cwd: WT,
  guardRepoRoot: 'c:/projects/rapitas',
};

test('package_install denial gives the lockfile edit procedure and its stop conditions', () => {
  const command = 'bun install --lockfile-only --ignore-scripts';
  const denial = decision({ tool_name: 'Bash', tool_input: { command }, cwd: WT }, ctx);
  assert.equal(denial?._kind, 'package_install');
  const reason = denial.hookSpecificOutput.permissionDecisionReason;
  for (const words of [
    // procedure
    'curl -s https://registry.npmjs.org/<pkg>/<version>',
    'curl.exe',
    'bun.lock',
    'package-lock.json',
    'pnpm-lock.yaml',
    'dist.integrity',
    'dist.tarball',
    'overrides',
    'git status --short',
    // stop conditions
    'dependencies, optionalDependencies, peerDependencies, peerDependenciesMeta, bundleDependencies, bin, engines, os, cpu, libc, license, funding, deprecated and the preinstall/install/postinstall scripts are identical',
    'nothing in the lockfile entry except version, URL and integrity would have to change',
    'every dependent range accepts the new version',
    'is not already in that lockfile',
    'change nothing and report it',
    'if a read fails or its JSON `version` is not the one you asked for, change nothing',
    // adding a dependency stays forbidden
    'Adding a NEW dependency cannot be done',
  ]) {
    assert.ok(reason.includes(words), words);
  }
});

// Each lockfile records `overrides` differently; npm's records none (npm 11 shrinkwrap.js).
for (const [scene, required] of [
  [
    'a root override is never copied into package-lock.json',
    [
      'package-lock.json never records `overrides`',
      'never add an `overrides` key to it',
      'only the resolved `node_modules/<pkg>` entries change',
    ],
  ],
  [
    'a parent-scoped override stops instead of counting as synced',
    ['a nested or parent-scoped override', 'is not covered: change nothing and report it'],
  ],
  [
    'bun and pnpm mirror overrides in their top-level section',
    [
      'bun.lock and pnpm-lock.yaml mirror it in their top-level `overrides`',
      'pnpm-workspace.yaml',
      'instead of adding a second',
    ],
  ],
]) {
  test(`overrides: ${scene}`, () => {
    const input = { tool_name: 'Bash', tool_input: { command: 'npm i zod' }, cwd: WT };
    const reason = decision(input, ctx).hookSpecificOutput.permissionDecisionReason;
    for (const words of required) assert.ok(reason.includes(words), words);
    assert.ok(!reason.includes('package-lock.json `packages[""]`, pnpm-lock.yaml'));
  });
}

test('the registry reads in the procedure are not denied in a worktree', () => {
  for (const command of [
    'curl -s https://registry.npmjs.org/ci-info/4.0.0',
    'curl.exe -s https://registry.npmjs.org/ci-info/4.0.0',
    'curl -s https://registry.npmjs.org/@types/bun/1.2.0',
    'curl.exe -s https://registry.npmjs.org/@types/bun/1.2.0',
  ]) {
    for (const tool_name of ['Bash', 'PowerShell']) {
      assert.equal(decision({ tool_name, tool_input: { command } }, ctx), undefined, command);
    }
  }
});

test('new dependencies and lockfile-only installs stay denied', () => {
  for (const command of [
    'bun install --lockfile-only --ignore-scripts',
    'npm update semver --package-lock-only',
    'pnpm add zod',
    'npm i zod',
    'yarn add zod',
  ]) {
    assert.equal(classify(command, ctx), 'package_install', command);
  }
});
