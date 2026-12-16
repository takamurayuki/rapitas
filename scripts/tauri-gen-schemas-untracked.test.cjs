/**
 * tauri-gen-schemas-untracked.test.cjs
 *
 * Pins the repository state that keeps a Tauri update from blocking deploys:
 * tauri-build rewrites rapitas-desktop/src-tauri/gen/schemas/ on every build, so
 * those files must stay untracked and ignored — otherwise the rewrite leaves the
 * primary checkout dirty and the auto-restart import refuses with working-tree-dirty.
 * Not responsible for the import logic itself (git-io.ts is deliberately unchanged).
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const SCHEMA_DIR = 'rapitas-desktop/src-tauri/gen/schemas';

test('gen/schemas has no tracked files', () => {
  // execFileSync throws if git fails, so a git error can never read as "empty".
  const tracked = execFileSync('git', ['ls-files', SCHEMA_DIR], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(tracked.trim(), '');
});

test('capabilities.json is ignored', () => {
  // Exit 0 = ignored, 1 = not ignored, 128 = git error; only 0 passes.
  const result = spawnSync('git', ['check-ignore', '-q', `${SCHEMA_DIR}/capabilities.json`], {
    cwd: ROOT,
  });
  assert.equal(result.status, 0);
});
