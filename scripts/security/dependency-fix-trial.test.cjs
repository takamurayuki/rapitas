/**
 * dependency-fix-trial.test (#1974)
 *
 * What a trial bump may move: workspace files, extra copies of unrelated packages,
 * unreadable git baselines, and the overrides floor that must follow a bump.
 * Process calls and file access are injected fakes.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const run = require('./dependency-fix-run.cjs');
const { unrelatedChanges, raiseOverride } = require('./dependency-fix-scope.cjs');

const NOW = new Date('2026-12-17T00:00:00Z');
const VITE =
  '{"advisories":{"1":{"module_name":"vite","severity":"high","github_advisory_id":"GHSA-p4f5-76q4-ffq7","patched_versions":">=7.3.8","findings":[{"version":"7.3.7"}]}}}';
const CLEAN = '{"advisories":{}}';
const WS = 'rapitas-frontend/pnpm-workspace.yaml';
const LOCK = 'rapitas-frontend/pnpm-lock.yaml';
const workspace = (rows, exclude = 'vite@7.3.8') =>
  `packages:\n  - '.'\noverrides:\n${rows}\nminimumReleaseAgeExclude:\n  - ${exclude}\n`;
const lock = (...e) => `packages:\n\n${e.map((x) => `  '${x}':\n    resolution: {}\n`).join('')}`;

/** Fake runner: the frontend audit is clean once vite was updated. */
function fake({ names, before = {}, after = {}, showStatus = 0, lsStatus = 0, writes = [] }) {
  let bumped = false;
  const exec = (cmd, args, opts = {}) => {
    const dir = opts.cwd && path.basename(opts.cwd);
    if (args[0] === 'audit') {
      return {
        status: 1,
        stdout:
          dir === 'rapitas-frontend' && !bumped ? VITE : dir === 'rapitas-backend' ? '{}' : CLEAN,
      };
    }
    if (args[0] === 'update') return ((bumped = true), { status: 0, stdout: '' });
    if (cmd === 'git' && args.includes('--name-only')) return { status: 0, stdout: names };
    if (cmd === 'git' && args[0] === 'diff') return { status: 0, stdout: 'PATCH' };
    if (cmd === 'git' && args[0] === 'ls-tree') {
      return { status: lsStatus, stdout: lsStatus ? '' : '100644 blob x\tf' };
    }
    if (cmd === 'git' && args[0] === 'show') {
      const side = args[1].startsWith('HEAD:') ? before : after;
      return { status: showStatus, stdout: side[args[1].replace(/^(HEAD)?:/, '')] ?? '' };
    }
    return { status: 0, stdout: '' };
  };
  return {
    exec,
    files: {
      read: (p) => (p.endsWith('pnpm-workspace.yaml') ? (before[WS] ?? null) : null),
      write: (p, t) => writes.push([p, t]),
    },
  };
}
async function prep(f) {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'depfix-trial-'));
  return { ...(await run.prepare({ ...f, now: NOW, exceptions: [], out })), out };
}

test('R1: an unrelated override in the workspace file goes to the issue', async () => {
  const r = await prep(
    fake({
      names: `${WS}\n`,
      before: { [WS]: workspace("  vite: '^7.3.7'\n  other: '^1.0.0'") },
      after: { [WS]: workspace("  vite: '^7.3.8'\n  other: '^2.0.0'") },
    }),
  );
  assert.equal(r.exitCode, 0);
  assert.equal(r.plan.createPr, false);
  assert.equal(r.plan.issueRows.length, 1);
});

test('R1: a new override row or a minimumReleaseAgeExclude change goes to the issue', () => {
  const allowed = new Set(['vite']);
  const base = workspace("  vite: '^7.3.7'");
  const check = (after) => unrelatedChanges({ file: WS, before: base, after, allowed });
  assert.deepEqual(check(workspace("  vite: '^7.3.8'")), []);
  assert.deepEqual(check(workspace("  vite: '^7.3.7'\n  fresh: '^1.0.0'")), ['fresh']);
  assert.deepEqual(check(workspace("  vite: '^7.3.7'", 'vite@7.3.8 || 7.4.0')), [
    'minimumReleaseAgeExclude',
  ]);
  assert.deepEqual(check(`${base}allowBuilds:\n  esbuild: true\n`), ['allowBuilds']);
});

test('R1: a second copy of an existing unrelated package is an upgrade; a new name is not', () => {
  const allowed = new Set(['vite']);
  const before = lock('vite@7.3.7', 'other@1.0.0');
  const check = (after) => unrelatedChanges({ file: LOCK, before, after, allowed });
  assert.deepEqual(check(lock('vite@7.3.8', 'other@1.0.0', 'newdep@1.0.0')), []);
  assert.deepEqual(check(lock('vite@7.3.8', 'other@1.0.0', 'other@2.0.0')), ['other']);
});

test('R2: an unreadable git baseline keeps the update out of the PR', async () => {
  const f = fake({
    names: `${LOCK}\n`,
    before: { [LOCK]: lock('vite@7.3.7') },
    after: { [LOCK]: lock('vite@7.3.8') },
    showStatus: 128,
  });
  const r = await prep(f);
  assert.equal(r.plan.createPr, false);
  assert.equal(fs.readFileSync(path.join(r.out, 'fix.patch'), 'utf8'), '');
});

test('R3: the existing overrides floor is raised with the bump, and only that row', async () => {
  const writes = [];
  const f = fake({
    names: `${WS}\n${LOCK}\n`,
    before: { [WS]: workspace("  vite: '^7.3.7'"), [LOCK]: lock('vite@7.3.7') },
    after: { [WS]: workspace("  vite: '^7.3.8'"), [LOCK]: lock('vite@7.3.8') },
    writes,
  });
  const r = await prep(f);
  assert.equal(r.plan.createPr, true);
  assert.equal(writes.length, 1);
  assert.match(writes[0][1], /vite: '\^7\.3\.8'/);
  assert.equal(
    raiseOverride(workspace("  vite: '^7.4.0'"), 'vite', '7.3.8'),
    workspace("  vite: '^7.4.0'"),
  );
  assert.equal(
    raiseOverride(workspace("  other: '^1.0.0'"), 'vite', '7.3.8'),
    workspace("  other: '^1.0.0'"),
  );
});

test('the PR search names the fixed branch and lifts the default 30 item limit', async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'depfix-pr-'));
  const plan = {
    outcome: 'success',
    createPr: true,
    branch: run.FIX_BRANCH,
    bumps: [
      {
        scope: 'frontend',
        pkg: 'vite',
        ghsa: ['G'],
        installedVersion: '7.3.7',
        minVersion: '7.3.8',
      },
    ],
    issueRows: [],
    closeIssue: true,
  };
  fs.writeFileSync(path.join(out, 'plan.json'), JSON.stringify(plan));
  fs.writeFileSync(path.join(out, 'fix.patch'), 'PATCH');
  const calls = [];
  const gh = (args) => (
    calls.push(args.join(' ')),
    args[0] === 'pr' && args[1] === 'list'
      ? JSON.stringify([{ headRefName: run.FIX_BRANCH }])
      : '[]'
  );
  const exec = () => assert.fail('an open PR on the fixed branch must stop before any git write');
  const env = { DEPENDENCY_FIX_TOKEN: 't', GITHUB_REPOSITORY: 'o/r' };
  assert.equal(await run.publish({ env, exec, gh, out }), 0);
  const list = calls.find((c) => c.startsWith('pr list'));
  assert.ok(list.includes(`--head ${run.FIX_BRANCH}`) && list.includes('--limit 1000'));
  assert.ok(!calls.some((c) => c.startsWith('pr create')));
  assert.equal(run.FIX_BRANCH, 'deps/security-fix-daily');
});

test('R2: an unreadable HEAD tree keeps the update out of the PR', async () => {
  const lockBefore = lock('vite@7.3.7', 'other@1.0.0');
  const lockAfter = lock('vite@7.3.8', 'other@2.0.0');
  const broken = await prep(
    fake({
      names: `${LOCK}\n`,
      before: { [LOCK]: lockBefore },
      after: { [LOCK]: lockAfter },
      lsStatus: 128,
    }),
  );
  assert.equal(broken.plan.createPr, false);
  assert.equal(fs.readFileSync(path.join(broken.out, 'fix.patch'), 'utf8'), '');
});

const ZED =
  '{"advisories":{"2":{"module_name":"zed","severity":"high","github_advisory_id":"GHSA-zzzz-zzzz-zzzz","patched_versions":">=1.2.4","findings":[{"version":"1.2.3"}]}}}';
const DESKTOP_SRC = 'rapitas-desktop/src/app.ts';

/** Runner where each scope's bump writes its own file list, and `git reset` undoes them all. */
function crossScope(audits, writesBy) {
  const applied = new Set();
  const exec = (cmd, args, opts = {}) => {
    const dir = opts.cwd && path.basename(opts.cwd);
    if (args[0] === 'audit') {
      const clean = dir === 'rapitas-backend' ? '{}' : CLEAN;
      return { status: 1, stdout: applied.has(dir) ? clean : (audits[dir] ?? clean) };
    }
    if (args[0] === 'update') return (applied.add(dir), { status: 0, stdout: '' });
    if (cmd === 'git' && args[0] === 'reset') return (applied.clear(), { status: 0, stdout: '' });
    if (cmd === 'git' && args.includes('--name-only')) {
      return { status: 0, stdout: [...applied].flatMap((d) => writesBy[d] ?? []).join('\n') };
    }
    if (cmd === 'git' && args[0] === 'diff') return { status: 0, stdout: 'PATCH' };
    return { status: 0, stdout: '' };
  };
  return { exec, files: { read: () => null, write: () => {} } };
}

const onlyIssue = (r, rows) => {
  assert.equal(r.exitCode, 0);
  assert.equal(r.plan.createPr, false);
  assert.equal(r.plan.issueRows.length, rows);
  assert.equal(fs.readFileSync(path.join(r.out, 'fix.patch'), 'utf8'), '');
};

test('a write outside the allow-list in a scope without bumps goes to the issue', async () => {
  onlyIssue(await prep(fake({ names: `${DESKTOP_SRC}\n` })), 1);
});

test('an unrelated change in a manifest of a scope without bumps goes to the issue', async () => {
  const manifest = 'rapitas-desktop/package.json';
  const f = fake({
    names: `${manifest}\n`,
    before: { [manifest]: '{"dependencies":{"other":"^1.0.0"}}' },
    after: { [manifest]: '{"dependencies":{"other":"^2.0.0"}}' },
  });
  onlyIssue(await prep(f), 1);
});

test('a bump that keeps writing into another scope ends in the issue, not in a failed run', async () => {
  const f = crossScope(
    { 'rapitas-frontend': VITE, 'rapitas-desktop': ZED },
    { 'rapitas-frontend': [DESKTOP_SRC] },
  );
  onlyIssue(await prep(f), 2);
});

test('a bump dirtying only its own scope leaves the other scope in the PR', async () => {
  const f = crossScope(
    { 'rapitas-frontend': VITE, 'rapitas-desktop': ZED },
    { 'rapitas-frontend': ['rapitas-frontend/src/app.ts'] },
  );
  const r = await prep(f);
  assert.equal(r.exitCode, 0);
  assert.equal(r.plan.createPr, true);
  assert.deepEqual(
    r.plan.bumps.map((b) => b.scope),
    ['desktop'],
  );
  assert.equal(r.plan.issueRows.length, 1);
});

const rows = (...r) => workspace(r.map((x) => `  ${x}`).join('\n'));
// NOTE: every negative case below also raises one ranged row, so it cannot pass on a
// matcher that simply never touches ranged keys.
const CONTROL = "'vite@<7.3.8': ^7.3.7";
const RAISED = "'vite@<7.3.8': ^7.3.8";

test('R4: every ranged row in the same bucket is raised and keys stay', () => {
  const keys = ['postcss@<8.5.10', 'postcss@<=8.5.11', 'postcss@<=8.5.17'];
  const at = (v) => rows(...keys.map((k) => `'${k}': ^${v}`));
  assert.equal(raiseOverride(at('8.5.10'), 'postcss', '8.5.18'), at('8.5.18'));
});

test('R4: other majors and other 0.x minors stay', () => {
  const major = (v) =>
    rows("'brace-expansion@<1.1.12': ^1.1.11", `'brace-expansion@>=5.0.0 <5.0.5': ^${v}`);
  assert.equal(raiseOverride(major('5.0.4'), 'brace-expansion', '5.0.5'), major('5.0.5'));
  const zero = (v) => rows("'esbuild@<0.24.3': ^0.24.0", `'esbuild@<0.25.1': ^${v}`);
  assert.equal(raiseOverride(zero('0.25.0'), 'esbuild', '0.25.1'), zero('0.25.1'));
});

test('R4: look-alike names and parent selectors stay', () => {
  const others = [
    "'vite-node@<8': ^7.0.0",
    "'vite-plugin': ^7.0.0",
    "'vite>esbuild': ^7.0.0",
    "'vite@7>esbuild': ^7.0.0",
    "'rollup>vite': ^7.0.0",
  ];
  const text = (control) => rows(control, ...others);
  assert.equal(raiseOverride(text(CONTROL), 'vite', '7.3.8'), text(RAISED));
  const css = (v) => rows(`postcss@<8.5.10: ^${v}`, 'postcss-selector-parser@<9: ^8.0.0');
  assert.equal(raiseOverride(css('8.5.9'), 'postcss', '8.5.10'), css('8.5.10'));
});

test('R4: quoted, scoped and CRLF rows keep their quoting and line endings', () => {
  const at = (v) =>
    rows(`js-yaml@>=4.0.0 <4.3.2: ^${v}`, `"js-yaml@>4.0.0 <=4.3.1": "^${v}"`).replace(
      /\n/g,
      '\r\n',
    );
  assert.equal(raiseOverride(at('4.3.2'), 'js-yaml', '4.3.3'), at('4.3.3'));
  const scoped = (v) => rows(`'@babel/core@<7.29.0': '^${v}'`).replace(/\n/g, '\r\n');
  assert.equal(raiseOverride(scoped('7.28.0'), '@babel/core', '7.29.0'), scoped('7.29.0'));
});

test('R4: rows at or above the floor stay', () => {
  const stay = ["'vite@<7.0.1': ^7.3.8", "'vite@<7.0.2': ^7.4.0"];
  assert.equal(raiseOverride(rows(CONTROL, ...stay), 'vite', '7.3.8'), rows(RAISED, ...stay));
});

test('R4: a bare key keeps raising regardless of the bucket', () => {
  assert.equal(
    raiseOverride(rows("vite: '^6.4.0'", CONTROL), 'vite', '7.3.8'),
    rows("vite: '^7.3.8'", RAISED),
  );
});

test('R4: empty text and an unreadable floor change nothing', () => {
  assert.equal(raiseOverride(rows(CONTROL), 'vite', '7.3.8'), rows(RAISED));
  assert.equal(raiseOverride('', 'vite', '7.3.8'), '');
  for (const floor of ['', 'latest', '7.3', undefined]) {
    assert.equal(raiseOverride(rows(CONTROL), 'vite', floor), rows(CONTROL));
  }
});

test('R4: prepare raises a ranged override row and keeps the PR', async () => {
  const writes = [];
  const at = (v) => workspace(`  'vite@>=7.0.0 <7.3.8': ^${v}`);
  const f = fake({
    names: `${WS}\n${LOCK}\n`,
    before: { [WS]: at('7.3.7'), [LOCK]: lock('vite@7.3.7') },
    after: { [WS]: at('7.3.8'), [LOCK]: lock('vite@7.3.8') },
    writes,
  });
  const r = await prep(f);
  assert.equal(r.plan.createPr, true);
  assert.deepEqual(
    writes.map((w) => w[1]),
    [at('7.3.8')],
  );
});

test('R4: digit-leading children of parent selectors stay', () => {
  const children = [
    "'vite@7>3d-engine': ^7.3.7",
    "'vite@7.3.0>2fa': ^7.3.7",
    "'vite@>=7>3d-engine': ^7.3.7",
  ];
  assert.equal(
    raiseOverride(rows(CONTROL, ...children), 'vite', '7.3.8'),
    rows(RAISED, ...children),
  );
});

test('R4: applyBump leaves a digit-leading child row unwritten', () => {
  const writes = [];
  const bump = { scope: 'frontend', pkg: 'vite', minVersion: '7.3.8' };
  const files = {
    read: () => rows("'vite@7>3d-engine': ^7.3.7"),
    write: (p, t) => writes.push(t),
  };
  run.applyBump(bump, () => ({ status: 0, stdout: '' }), files);
  assert.deepEqual(writes, []);
});
