/**
 * dependency-fix-plan tests (#1973)
 *
 * One block per scene A-G of the daily dependency security fix, plus the
 * same-major rule and the identity of a bump set.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  pickSameMajorFix,
  branchFor,
  planDependencyFixes,
  planFromReports,
} = require('./dependency-fix-plan.cjs');

const NOW = new Date('2026-12-17T00:00:00Z');
const f = (pkg, installedVersion, patchedRange, over = {}) => ({
  scope: 'frontend',
  pkg,
  ghsa: `GHSA-${pkg.slice(0, 4).padEnd(4, 'x')}-aaaa-bbbb`,
  severity: 'high',
  title: 't',
  installedVersion,
  patchedRange,
  ...over,
});
const plan = (findings, extra = {}) =>
  planDependencyFixes({ findings, exceptions: [], now: NOW, ...extra });
const exc = (x, expires, ghsa = x.ghsa) => ({
  scope: x.scope,
  ghsa,
  package: x.pkg,
  reason: 'r',
  expires,
});
const pnpmText = (pkg, version, patched, id = 'GHSA-p4f5-76q4-ffq7') =>
  JSON.stringify({
    advisories: {
      1: {
        module_name: pkg,
        severity: 'high',
        github_advisory_id: id,
        patched_versions: patched,
        findings: [{ version }],
      },
    },
  });

test('same major: 7.3.7 to 7.3.8 is a bump', () => {
  assert.deepEqual(pickSameMajorFix('7.3.7', '>=7.3.8'), { ok: true, minVersion: '7.3.8' });
});
test('same major: 7.3.7 to 8.0.0 is not', () => {
  assert.equal(pickSameMajorFix('7.3.7', '>=8.0.0').ok, false);
});
test('zero-major treats minor as major', () => {
  assert.equal(pickSameMajorFix('0.5.1', '>=0.6.0').ok, false);
  assert.equal(pickSameMajorFix('0.5.1', '>=0.5.9').ok, true);
});
test('no fixed version is not a bump', () => {
  assert.equal(pickSameMajorFix('7.3.7', null).ok, false);
  assert.equal(pickSameMajorFix('7.3.7', '').ok, false);
  assert.equal(pickSameMajorFix(null, '>=7.3.8').ok, false);
});
test('compares versions numerically', () => {
  assert.equal(pickSameMajorFix('7.3.9', '>=7.3.10').minVersion, '7.3.10');
});
test('fix not above installed is C', () => {
  assert.equal(pickSameMajorFix('7.3.7', '>=7.3.7').ok, false);
});
test('prerelease is never a fix target', () => {
  assert.equal(pickSameMajorFix('7.3.7', '>=7.4.0-beta.1').ok, false);
  assert.equal(pickSameMajorFix('7.3.7-rc.1', '>=7.3.8').ok, false);
});
test('picks same-major candidate from union range', () => {
  assert.equal(pickSameMajorFix('6.4.0', '>=6.4.2 <7.0.0 || >=7.3.8').minVersion, '6.4.2');
  assert.equal(pickSameMajorFix('7.3.0', '>=6.4.2 <7.0.0 || >=7.3.8').minVersion, '7.3.8');
});

test('scene A: no findings succeeds without PR', () => {
  const p = plan([]);
  assert.equal(p.outcome, 'success');
  assert.deepEqual([p.bumps, p.issueRows, p.createPr, p.closeIssue], [[], [], false, true]);
});

test('scene B: same-major fix is bumped; several make one PR', () => {
  const one = plan([f('vite', '7.3.7', '>=7.3.8')]);
  assert.equal(one.outcome, 'success');
  assert.equal(one.bumps[0].minVersion, '7.3.8');
  assert.equal(one.createPr, true);
  const two = plan([
    f('vite', '7.3.7', '>=7.3.8'),
    f('zod', '3.1.0', '>=3.1.2', { scope: 'backend' }),
  ]);
  assert.equal(two.bumps.length, 2);
  assert.equal(two.createPr, true);
  assert.match(two.branch, /^deps\/security-fix-[0-9a-f]{12}$/);
});

test('scene C: cross-major, no fix, unknown version go to the issue', () => {
  const p = plan([
    f('vite', '7.3.7', '>=8.0.0'),
    f('nofix', '1.0.0', null),
    f('bunpkg', null, null, { scope: 'backend' }),
  ]);
  assert.deepEqual(p.bumps, []);
  assert.equal(p.createPr, false);
  assert.equal(p.closeIssue, false);
  assert.deepEqual(
    p.issueRows.map((r) => r.pkg),
    ['vite', 'nofix', 'bunpkg'],
  );
  assert.equal(p.issueRows[0].scope, 'frontend');
  assert.equal(p.issueRows[0].installedVersion, '7.3.7');
});

test('scene C: one unfixable advisory keeps the whole package out of the bump', () => {
  const p = plan([
    f('vite', '7.3.7', '>=7.3.8'),
    f('vite', '7.3.7', '>=8.0.0', { ghsa: 'GHSA-zzzz-aaaa-bbbb' }),
  ]);
  assert.deepEqual(p.bumps, []);
  assert.equal(p.issueRows.length, 2);
});

test('scene D: an unexpired exception is not acted on', () => {
  const x = f('vite', '7.3.7', '>=7.3.8');
  const p = planDependencyFixes({ findings: [x], exceptions: [exc(x, '2026-12-17')], now: NOW });
  assert.deepEqual([p.bumps, p.issueRows, p.createPr, p.outcome], [[], [], false, 'success']);
});

test('expired exception is not excused', () => {
  const x = f('vite', '7.3.7', '>=7.3.8');
  const ex = exc(x, '2026-12-17');
  const last = new Date('2026-12-17T23:59:58Z');
  assert.equal(planDependencyFixes({ findings: [x], exceptions: [ex], now: last }).bumps.length, 0);
  const next = new Date('2026-12-18T00:00:00Z');
  assert.equal(planDependencyFixes({ findings: [x], exceptions: [ex], now: next }).bumps.length, 1);
});

test('ghsa match is case insensitive', () => {
  const x = f('vite', '7.3.7', '>=7.3.8');
  const ex = exc(x, '2027-01-01', x.ghsa.toLowerCase());
  assert.equal(planDependencyFixes({ findings: [x], exceptions: [ex], now: NOW }).bumps.length, 0);
});

test('scene E: open PR with same branch skips creation', () => {
  const findings = [f('vite', '7.3.7', '>=7.3.8')];
  const { branch } = plan(findings);
  const dup = plan(findings, { openPrs: [{ headRefName: branch }] });
  assert.equal(dup.outcome, 'success');
  assert.equal(dup.createPr, false);
  assert.equal(dup.bumps.length, 1);
  assert.equal(plan(findings, { openPrs: [{ headRefName: 'deps/other' }] }).createPr, true);
});

test('scene E: the issue is still reconciled while the PR is skipped', () => {
  const findings = [f('vite', '7.3.7', '>=7.3.8'), f('nofix', '1.0.0', null)];
  const { branch } = plan(findings);
  const p = plan(findings, { openPrs: [{ headRefName: branch }] });
  assert.equal(p.createPr, false);
  assert.equal(p.issueRows.length, 1);
});

test('scene F: a bump that leaves the advisory goes to the issue', () => {
  const x = f('vite', '7.3.7', '>=7.3.8');
  const p = plan([x], { residual: [`frontend|vite|${x.ghsa.toLowerCase()}`] });
  assert.deepEqual(p.bumps, []);
  assert.equal(p.createPr, false);
  assert.equal(p.issueRows[0].reason, 'still-vulnerable-after-bump');
});

test('scene F then E: fingerprint comes from the final bumps', () => {
  const vite = f('vite', '7.3.7', '>=7.3.8');
  const zod = f('zod', '3.1.0', '>=3.1.2');
  const residual = [`frontend|zod|${zod.ghsa}`];
  const final = plan([vite, zod], { residual });
  assert.deepEqual(
    final.bumps.map((b) => b.pkg),
    ['vite'],
  );
  assert.equal(final.branch, plan([vite]).branch);
  const dup = plan([vite, zod], { residual, openPrs: [{ headRefName: final.branch }] });
  assert.equal(dup.createPr, false);
});

test('fingerprint is order independent', () => {
  const a = { scope: 'frontend', pkg: 'a', minVersion: '1.0.1' };
  const b = { scope: 'backend', pkg: 'b', minVersion: '2.0.1' };
  assert.equal(branchFor([a, b]).branch, branchFor([b, a]).branch);
});

test('scene G: empty and non-JSON report fail', () => {
  for (const text of ['', '   ', 'not json']) {
    const p = planFromReports({
      reports: [{ scope: 'frontend', format: 'pnpm', text }],
      exceptions: [],
      now: NOW,
    });
    assert.equal(p.outcome, 'failure');
    assert.equal(p.createPr, false);
    assert.deepEqual(p.issueRows, []);
  }
});

test('scene G: error-shaped report fails', () => {
  const p = planFromReports({
    reports: [{ scope: 'frontend', format: 'pnpm', text: '{"error":{"code":"X"}}' }],
    exceptions: [],
    now: NOW,
  });
  assert.equal(p.outcome, 'failure');
  assert.match(p.errors[0], /not an audit result/);
});

test('scene G: one unreadable report fails even when another has a fix', () => {
  const p = planFromReports({
    reports: [
      { scope: 'frontend', format: 'pnpm', text: pnpmText('vite', '7.3.7', '>=7.3.8') },
      { scope: 'backend', format: 'bun', text: '' },
    ],
    exceptions: [],
    now: NOW,
  });
  assert.equal(p.outcome, 'failure');
  assert.equal(p.createPr, false);
});

test('planFromReports end to end from raw report text', () => {
  const p = planFromReports({
    reports: [
      { scope: 'frontend', format: 'pnpm', text: pnpmText('vite', '7.3.7', '>=7.3.8') },
      { scope: 'desktop', format: 'pnpm', text: '{"advisories":{}}' },
      { scope: 'backend', format: 'bun', text: '{}' },
    ],
    exceptions: [],
    now: NOW,
  });
  assert.equal(p.outcome, 'success');
  assert.deepEqual(
    p.bumps.map((b) => `${b.scope}:${b.pkg}@${b.minVersion}`),
    ['frontend:vite@7.3.8'],
  );
  assert.equal(p.createPr, true);
});

test('same package in two buckets: another advisory not covering a copy keeps it out of B', () => {
  const p = plan([
    f('vite', '0.5.1', '>=0.5.9'),
    f('vite', '0.6.0', '>=0.6.2', { ghsa: 'GHSA-vvvv-aaaa-bbbb' }),
  ]);
  assert.deepEqual(p.bumps, []);
  assert.equal(p.issueRows.length, 2);
  assert.equal(p.issueRows[0].reason, 'no-single-version-fixes-all');
});

test('one advisory on two copies whose range covers both buckets is bumped per copy', () => {
  const p = plan([
    f('vite', '0.5.1', '>=0.5.9 || >=0.6.2', { installedVersions: ['0.5.1', '0.6.0'] }),
  ]);
  assert.deepEqual(p.bumps.map((b) => `${b.installedVersion}->${b.minVersion}`).sort(), [
    '0.5.1->0.5.9',
    '0.6.0->0.6.2',
  ]);
});

test('scene G: a missing report entry fails instead of throwing', () => {
  const p = planFromReports({ reports: [null], exceptions: [], now: NOW });
  assert.equal(p.outcome, 'failure');
});

// NOTE: scripts/security/dependency-fix-run.cjs (the production entry) is built in #1974;
// until then this drives the same public calls in the order that runner makes them.
test('dependency-fix-run.cjs call order: planFromReports twice, residual on the second', () => {
  const reports = [
    { scope: 'frontend', format: 'pnpm', text: pnpmText('vite', '7.3.7', '>=7.3.8') },
    { scope: 'backend', format: 'bun', text: '{}' },
  ];
  const first = planFromReports({ reports, exceptions: [], now: NOW, openPrs: [] });
  assert.equal(first.createPr, true);
  const second = planFromReports({
    reports,
    exceptions: [],
    now: NOW,
    openPrs: [{ headRefName: first.branch }],
    residual: [],
  });
  assert.equal(second.outcome, 'success');
  assert.equal(second.createPr, false);
  const failed = planFromReports({
    reports,
    exceptions: [],
    now: NOW,
    residual: ['frontend|vite|GHSA-p4f5-76q4-ffq7'],
  });
  assert.deepEqual(failed.bumps, []);
  assert.equal(failed.issueRows[0].reason, 'still-vulnerable-after-bump');
});

test('malformed or unsupported ranges are never a B candidate', () => {
  for (const r of [
    '>=7.3.8.1',
    '^7.3.8',
    '>7.3.7',
    '~7.3.8',
    '>=7.3.8 foo',
    'garbage',
    '>=7.3.8 ||',
  ]) {
    assert.equal(pickSameMajorFix('7.3.7', r).ok, false, r);
  }
});

test('a candidate must satisfy the upper bound of its own alternative', () => {
  assert.equal(pickSameMajorFix('7.3.7', '>=7.4.0 <7.3.9').ok, false);
  assert.equal(pickSameMajorFix('7.3.7', '>=7.3.8 <7.4.0').minVersion, '7.3.8');
});

test('scene C keeps the known cross-major fix in the issue row', () => {
  const p = plan([f('vite', '7.3.7', '>=8.0.0')]);
  assert.equal(p.issueRows[0].fixedVersion, '8.0.0');
});

test('same package: a C copy keeps the fixable copy out of the PR too', () => {
  const p = plan([
    f('vite', '7.3.7', '>=7.3.8'),
    f('vite', '6.4.0', '>=7.3.8', { ghsa: 'GHSA-zzzz-aaaa-bbbb' }),
  ]);
  assert.deepEqual(p.bumps, []);
  assert.equal(p.createPr, false);
  assert.equal(p.issueRows.length, 2);
});

test('every installed copy of one advisory is judged, not just the first', () => {
  const p = plan([f('vite', '7.3.7', '>=7.3.8', { installedVersions: ['7.3.7', '6.4.0'] })]);
  assert.deepEqual(p.bumps, []);
  assert.equal(p.issueRows.length, 2);
  const ok = plan([f('vite', '7.3.7', '>=7.3.8', { installedVersions: ['7.3.7', '7.3.5'] })]);
  assert.equal(ok.bumps.length, 2);
});

test('expiry is valid through 23:59:59Z of the expiry day', () => {
  const x = f('vite', '7.3.7', '>=7.3.8');
  const ex = exc(x, '2026-12-17');
  const at = new Date('2026-12-17T23:59:59Z');
  assert.equal(planDependencyFixes({ findings: [x], exceptions: [ex], now: at }).bumps.length, 0);
});

const jointCase = (installed, r1, r2) =>
  plan([f('vite', installed, r1), f('vite', installed, r2, { ghsa: 'GHSA-zzzz-aaaa-bbbb' })]);

test('one version must fix every advisory on the package: counterexample table', () => {
  const cases = [
    ['7.3.7', '>=7.3.8 <7.4.0 || >=8.0.0', '>=7.4.1'],
    ['0.5.1', '>=0.5.2 <0.5.5 || >=0.6.0', '>=0.5.6'],
    ['7.3.7', '>=7.3.8 <7.3.9', '>=7.3.9'],
  ];
  for (const [inst, r1, r2] of cases) {
    const p = jointCase(inst, r1, r2);
    assert.deepEqual(p.bumps, [], `${inst} ${r1} + ${r2}`);
    assert.equal(p.createPr, false);
    assert.equal(p.issueRows.length, 2);
    assert.equal(p.issueRows[0].reason, 'no-single-version-fixes-all');
  }
});

test('joint fix picks the lowest version that satisfies every range', () => {
  assert.equal(jointCase('7.3.7', '>=7.3.8', '>=7.3.9').bumps[0].minVersion, '7.3.9');
  assert.equal(
    jointCase('7.3.7', '>=7.3.8 <7.3.9 || >=7.4.2', '>=7.3.9').bumps[0].minVersion,
    '7.4.2',
  );
  assert.equal(jointCase('7.3.7', '>=7.3.8', '>=7.3.8').bumps[0].minVersion, '7.3.8');
});

test('a range with a prerelease bound is unreadable, never a B candidate', () => {
  const ranges = ['>=7.3.8 <=7.3.8-beta.1', '>=7.3.8 <7.4.0-rc.1', '>=7.3.8-beta.1'];
  for (const r of ranges) {
    assert.equal(pickSameMajorFix('7.3.7', r).ok, false, r);
    const p = plan([f('vite', '7.3.7', r)]);
    assert.deepEqual(p.bumps, [], r);
    assert.equal(p.createPr, false, r);
    assert.equal(p.issueRows.length, 1, r);
  }
});

test('unreadable inputs are never B: table of versions, ranges and mixed copies', () => {
  const rangeOk = '>=7.3.8';
  const cases = [
    ['prerelease installed', { installedVersions: ['7.3.7-rc.1'] }, rangeOk],
    ['build metadata installed', { installedVersions: ['7.3.7+build'] }, rangeOk],
    ['padded installed', { installedVersions: [' 7.3.7'] }, rangeOk],
    ['caret range', { installedVersions: ['7.3.7'] }, '^7.3.8'],
    ['tilde range', { installedVersions: ['7.3.7'] }, '~7.3.8'],
    ['partial upper bound', { installedVersions: ['6.4.0'] }, '>=6.4.2 <7'],
    ['prerelease range', { installedVersions: ['7.3.7'] }, '>=7.3.8-beta.1'],
    ['missing copy mixed in', { installedVersions: ['7.3.7', undefined] }, rangeOk],
    ['null copy mixed in', { installedVersions: ['7.3.7', null] }, rangeOk],
    ['number copy mixed in', { installedVersions: ['7.3.7', 7] }, rangeOk],
    ['object copy mixed in', { installedVersions: ['7.3.7', {}] }, rangeOk],
    ['only a number copy', { installedVersions: [7] }, rangeOk],
    ['no copies at all', { installedVersions: [], installedVersion: null }, rangeOk],
    ['number range', { installedVersions: ['7.3.7'] }, 7],
  ];
  for (const [name, over, range] of cases) {
    const p = plan([f('vite', '7.3.7', range, over)]);
    assert.deepEqual(p.bumps, [], name);
    assert.equal(p.createPr, false, name);
    assert.ok(p.issueRows.length >= 1, name);
  }
});

test('raw pnpm report with one copy missing its version goes to the issue', () => {
  const text = JSON.stringify({
    advisories: {
      1: {
        module_name: 'vite',
        severity: 'high',
        github_advisory_id: 'GHSA-p4f5-76q4-ffq7',
        patched_versions: '>=7.3.8',
        findings: [{ version: '7.3.7' }, {}],
      },
    },
  });
  const p = planFromReports({
    reports: [{ scope: 'frontend', format: 'pnpm', text }],
    exceptions: [],
    now: NOW,
  });
  assert.deepEqual(p.bumps, []);
  assert.equal(p.createPr, false);
  assert.equal(p.issueRows.length, 2);
});

test('versions whose numbers exceed the safe integer range are never B: table', () => {
  const cases = [
    ['9007199254740992.0.0', '>=9007199254740993.0.1'],
    ['9007199254740995.0.0', '>=9007199254740996.0.1'],
    ['0.9007199254740992.0', '>=0.9007199254740993.1'],
    ['1.0.9007199254740992', '>=1.0.9007199254740993'],
    ['7.3.7', '>=7.3.9007199254740993'],
    ['01.2.3', '>=1.2.4'],
    ['7.3.7', '>=07.3.8'],
  ];
  for (const [inst, range] of cases) {
    assert.equal(pickSameMajorFix(inst, range).ok, false, `${inst} ${range}`);
    const p = plan([f('vite', inst, range, { installedVersions: [inst] })]);
    assert.deepEqual(p.bumps, [], `${inst} ${range}`);
    assert.equal(p.createPr, false);
    assert.equal(p.issueRows.length, 1);
  }
  assert.equal(pickSameMajorFix('9007199254740991.0.0', '>=9007199254740991.0.1').ok, true);
});
