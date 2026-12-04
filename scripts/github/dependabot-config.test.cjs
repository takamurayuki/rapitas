/**
 * dependabot-config.test
 *
 * Pins .github/dependabot.yml: every update target groups patch+minor into one
 * pull request, ignores semver-major and sends version updates to develop. Reads
 * the shipped file only; it does not ask GitHub how Dependabot behaves.
 */
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { parseYaml } = require('../gates/workflow-yaml.cjs');

const root = path.join(__dirname, '..', '..');
const config = parseYaml(fs.readFileSync(path.join(root, '.github', 'dependabot.yml'), 'utf8'));

/** Every update target: [ecosystem, directory]. */
const TARGETS = [
  ['npm', '/'],
  ['bun', '/rapitas-backend'],
  ['npm', '/rapitas-frontend'],
  ['npm', '/rapitas-desktop'],
  ['cargo', '/rapitas-desktop/src-tauri'],
  ['github-actions', '/'],
];

const key = (ecosystem, directory) => `${ecosystem} ${directory}`;

test('the update targets are exactly the listed ecosystems and directories', () => {
  assert.deepEqual(
    config.updates.map((u) => key(u['package-ecosystem'], u.directory)).sort(),
    TARGETS.map(([e, d]) => key(e, d)).sort(),
  );
});

for (const [ecosystem, directory] of TARGETS) {
  test(`${ecosystem} ${directory}: one patch+minor group, no major, develop, cooldown`, () => {
    const entry = config.updates.find(
      (u) => u['package-ecosystem'] === ecosystem && u.directory === directory,
    );
    assert.ok(entry, 'entry is missing');
    assert.equal(entry['target-branch'], 'develop');
    assert.deepEqual(entry.groups, {
      'minor-and-patch': { patterns: ['*'], 'update-types': ['minor', 'patch'] },
    });
    assert.deepEqual(entry.ignore, [
      { 'dependency-name': '*', 'update-types': ['version-update:semver-major'] },
    ]);
    // parseYaml keeps numbers as strings.
    assert.deepEqual(entry.cooldown, { 'default-days': '7' });
    assert.deepEqual(entry.schedule, { interval: 'weekly', day: 'monday' });
    assert.equal(entry['open-pull-requests-limit'], '5');
  });
}

test('the auto-merge manifest directories cover every configured package directory', () => {
  const { MANIFEST_DIRECTORIES } = require('./dependabot-merge-judgment.cjs');
  const configured = config.updates
    .filter((u) => u['package-ecosystem'] !== 'github-actions')
    .map((u) => u.directory.replace(/^\//, ''));
  assert.deepEqual([...MANIFEST_DIRECTORIES].sort(), configured.sort());
});
