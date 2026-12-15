/**
 * dependabot-auto-merge.test
 *
 * Drives the runner with a fake `gh`, clock and wait. Nothing reaches GitHub,
 * the backend or ports 3000/3001.
 */
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { autoMerge, readJson, report } = require('./dependabot-auto-merge.cjs');

const REPO = 'owner/name';
const HEAD = 'a'.repeat(40);
const gates = { checks: [{ name: 'Lint Code', mode: 'required' }] };

const green = {
  name: 'Lint Code',
  status: 'completed',
  conclusion: 'success',
  app: { slug: 'github-actions' },
};
const running = { ...green, status: 'in_progress', conclusion: null };

const basePr = {
  user: { login: 'dependabot[bot]', type: 'Bot' },
  state: 'open',
  draft: false,
  head: { sha: HEAD, repo: { full_name: REPO } },
  base: { ref: 'develop' },
  commits: 1,
  changed_files: 1,
  mergeable_state: 'clean',
};

/**
 * A fake gh. `prs` and `checks` are consumed one per read and the last repeats,
 * so a case can change the answer between the first judgment and the re-read.
 */
function fakeGh({
  prs = [basePr],
  checks = [[green]],
  current = [gates],
  failRead,
  rejectMerge,
} = {}) {
  const calls = [];
  const next = (list) => (list.length > 1 ? list.shift() : list[0]);
  const gh = (args) => {
    calls.push(args);
    if (args.includes('PUT')) {
      if (rejectMerge) throw new Error('HTTP 405: Pull Request is not mergeable');
      return '{"merged":true}';
    }
    const url = args[1];
    if (failRead && url.includes(failRead)) throw new Error('HTTP 403');
    if (url.endsWith('/pulls/7')) return JSON.stringify(next(prs));
    if (url.includes('/contents/')) {
      assert.equal(url, `repos/${REPO}/contents/.github/quality-gates.json?ref=develop`);
      const definition = next(current);
      const text = typeof definition === 'string' ? definition : JSON.stringify(definition);
      return JSON.stringify({ content: Buffer.from(text).toString('base64') });
    }
    if (url.includes('/commits?')) {
      return JSON.stringify([
        {
          sha: HEAD,
          author: { login: 'dependabot[bot]' },
          committer: { login: 'web-flow' },
          commit: { verification: { verified: true } },
        },
      ]);
    }
    if (url.includes('/files?')) {
      return JSON.stringify([{ filename: 'package.json', status: 'modified' }]);
    }
    const runs = next(checks);
    return JSON.stringify({ total_count: runs.length, check_runs: runs });
  };
  return { gh, merges: () => calls.filter((a) => a.includes('PUT')) };
}

function run(fake, over = {}) {
  let clock = 0;
  const waits = [];
  const result = autoMerge({
    repo: REPO,
    number: '7',
    eventSha: HEAD,
    dependencies: [{ updateType: 'version-update:semver-patch' }],
    gates,
    gh: fake.gh,
    wait: (ms) => {
      waits.push(ms);
      clock += ms;
    },
    now: () => clock,
    timeoutMs: 180_000,
    intervalMs: 60_000,
    ...over,
  });
  return { result, waits };
}

test('merges once, naming the judged head and squash', () => {
  const fake = fakeGh();
  const { result } = run(fake);
  assert.equal(result.action, 'merged');
  assert.deepEqual(fake.merges(), [
    [
      'api',
      '-X',
      'PUT',
      `repos/${REPO}/pulls/7/merge`,
      '-f',
      `sha=${HEAD}`,
      '-f',
      'merge_method=squash',
    ],
  ]);
});

test('waits for a running check, then merges', () => {
  const fake = fakeGh({ checks: [[running], [green]] });
  const { result, waits } = run(fake);
  assert.equal(result.action, 'merged');
  assert.deepEqual(waits, [60_000]);
  assert.equal(fake.merges().length, 1);
});

test('gives up at the timeout without merging', () => {
  const fake = fakeGh({ checks: [[running]] });
  const { result, waits } = run(fake);
  assert.equal(result.action, 'skip');
  assert.match(result.reason, /timed out/);
  assert.equal(waits.length, 3);
  assert.equal(fake.merges().length, 0);
});

for (const [name, changed, notify] of [
  ['head moved', { head: { sha: 'b'.repeat(40), repo: { full_name: REPO } } }, false],
  ['base retargeted to main', { base: { ref: 'main' } }, true],
  ['pull request closed', { state: 'closed' }, false],
]) {
  test(`the re-read before merging stops it: ${name}`, () => {
    const fake = fakeGh({ prs: [basePr, { ...basePr, ...changed }] });
    const { result } = run(fake);
    assert.equal(result.action, 'skip');
    assert.equal(result.notify, notify);
    assert.equal(fake.merges().length, 0);
  });
}

test('a check restarted before the re-read is waited for again', () => {
  const fake = fakeGh({ checks: [[green], [running], [green]] });
  const { result, waits } = run(fake);
  assert.equal(result.action, 'merged');
  assert.equal(waits.length, 1);
  assert.equal(fake.merges().length, 1);
});

// develop's gate definition can change while the run waits; the checkout cannot.
const lint = { name: 'Lint Code', mode: 'required' };
const extraAs = (mode) => ({ checks: [lint, { name: 'Extra', mode }] });
const extra = (over = {}) => ({ ...green, name: 'Extra', ...over });
const failedExtra = extra({ conclusion: 'failure' });
const runningExtra = extra({ status: 'in_progress', conclusion: null });

for (const [name, before, after, extraRun, reason] of [
  [
    'a new conditional check that failed',
    { checks: [lint] },
    extraAs('conditional'),
    failedExtra,
    /"Extra" finished with failure/,
  ],
  [
    'an advisory check made required that is still running',
    extraAs('advisory'),
    extraAs('required'),
    runningExtra,
    /timed out waiting: "Extra" is running/,
  ],
  [
    'an advisory check made conditional that failed',
    extraAs('advisory'),
    extraAs('conditional'),
    failedExtra,
    /"Extra" finished with failure/,
  ],
  [
    'a new required check that never reports',
    { checks: [lint] },
    extraAs('required'),
    null,
    /timed out waiting: "Extra" has not reported/,
  ],
]) {
  test(`gates changed on develop during the wait: ${name}`, () => {
    const later = extraRun ? [green, extraRun] : [green];
    const fake = fakeGh({ checks: [[running], later], current: [before, after] });
    const { result } = run(fake, { gates: before });
    assert.equal(result.action, 'skip');
    assert.match(result.reason, reason);
    assert.equal(fake.merges().length, 0);
  });

  test(`gates changed on develop before the re-read: ${name}`, () => {
    const runs = extraRun ? [green, extraRun] : [green];
    const fake = fakeGh({ checks: [runs], current: [before, after] });
    const { result } = run(fake, { gates: before });
    assert.equal(result.action, 'skip');
    assert.equal(fake.merges().length, 0);
  });
}

test('merges once a check newly required on develop succeeds', () => {
  const fake = fakeGh({
    checks: [
      [green, runningExtra],
      [green, extra()],
    ],
    current: [extraAs('required')],
  });
  const { result } = run(fake, { gates: extraAs('advisory') });
  assert.equal(result.action, 'merged');
  assert.equal(fake.merges().length, 1);
});

test('a check develop no longer lists still blocks, as the checkout does', () => {
  const fake = fakeGh({
    checks: [[green, failedExtra]],
    current: [{ checks: [lint] }],
  });
  const { result } = run(fake, { gates: extraAs('required') });
  assert.equal(result.action, 'skip');
  assert.equal(fake.merges().length, 0);
});

for (const [name, current] of [
  ['not JSON', 'not json'],
  ['empty', { checks: [] }],
  ['without a required check', { checks: [{ name: 'Lint Code', mode: 'advisory' }] }],
]) {
  test(`merges nothing when develop's gate definition is ${name}`, () => {
    const fake = fakeGh({ current: [current] });
    const { result } = run(fake);
    assert.equal(result.action, 'skip');
    assert.equal(fake.merges().length, 0);
  });
}

for (const failRead of ['/pulls/7', '/commits?', '/files?', '/check-runs', '/contents/']) {
  test(`a failed read of ${failRead} throws and merges nothing`, () => {
    const fake = fakeGh({ failRead });
    assert.throws(() => run(fake), /HTTP 403/);
    assert.equal(fake.merges().length, 0);
  });
}

test('a refused merge is reported as a failure and not retried', () => {
  const fake = fakeGh({ rejectMerge: true });
  const { result } = run(fake);
  assert.equal(result.action, 'merge-failed');
  assert.match(result.reason, /HTTP 405/);
  assert.equal(fake.merges().length, 1);
});

test('a PR aimed at main is not merged and is announced with its number', () => {
  const fake = fakeGh({ prs: [{ ...basePr, base: { ref: 'main' } }] });
  const { result } = run(fake);
  assert.equal(fake.merges().length, 0);
  const lines = [];
  let summary = '';
  report(result, '7', { log: (l) => lines.push(l), summarize: (t) => (summary += t) });
  assert.match(lines.join('\n'), /^::warning::.*#7/);
  assert.match(summary, /#7/);
});

test('external text cannot start a new workflow command', () => {
  const lines = [];
  let summary = '';
  report({ action: 'skip', reason: 'x\n::error::injected\r%0A', notify: false }, '7', {
    log: (l) => lines.push(l),
    summarize: (t) => (summary += t),
  });
  assert.equal(lines.length, 1);
  assert.ok(!/[\r\n]/.test(lines[0]));
  assert.ok(lines[0].includes('%250A'));
  assert.equal(summary.trim().split('\n').length, 1);
});

test('an unreadable metadata or gate file reads as null', () => {
  assert.equal(
    readJson(() => 'not json'),
    null,
  );
  assert.equal(
    readJson(() => undefined),
    null,
  );
  assert.equal(
    readJson(() => require('node:fs').readFileSync(path.join(__dirname, 'missing.json'), 'utf8')),
    null,
  );
});
