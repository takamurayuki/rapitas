/**
 * dependency-fix-workflow.test (#1974)
 *
 * Pins dependency-security-fix.yml (triggers, permissions, token check order) and
 * exercises the runner's I/O with injected `exec` and `gh` fakes. It does not run
 * GitHub Actions, pnpm or bun.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseYaml } = require('../gates/workflow-yaml.cjs');
const run = require('./dependency-fix-run.cjs');

const ROOT = path.join(__dirname, '..', '..');
const workflow = () =>
  parseYaml(
    fs.readFileSync(path.join(ROOT, '.github/workflows/dependency-security-fix.yml'), 'utf8'),
  );
const NOW = new Date('2026-12-17T00:00:00Z');

const pnpmAudit = (advs) =>
  JSON.stringify({
    advisories: Object.fromEntries(
      advs.map((a, i) => [
        i,
        {
          module_name: a.pkg,
          severity: 'high',
          github_advisory_id: a.id,
          patched_versions: a.patched,
          findings: [{ version: a.version }],
        },
      ]),
    ),
  });
const CLEAN = JSON.stringify({ advisories: {} });
const VITE = { pkg: 'vite', id: 'GHSA-p4f5-76q4-ffq7', patched: '>=7.3.8', version: '7.3.7' };
const ZED = { pkg: 'zed', id: 'GHSA-zzzz-bbbb-cccc', patched: '>=1.2.4', version: '1.2.3' };
const BIG = { pkg: 'big', id: 'GHSA-aaaa-bbbb-cccc', patched: '>=3.0.0', version: '2.1.0' };
const SCOPES = {
  'rapitas-frontend': 'frontend',
  'rapitas-desktop': 'desktop',
  'rapitas-backend': 'backend',
};

/** Fake world: audits depend on which bumps were applied; `bumped` holds `scope:pkg`. */
function world({
  audits,
  bumpFails = [],
  keepVulnerable = [],
  diff,
  before = {},
  after = {},
  resetFails = false,
  installFails = [],
  showStatus = 0,
}) {
  const calls = [];
  const bumped = new Set();
  const exec = (cmd, args, opts = {}) => {
    calls.push([cmd, ...args].join(' '));
    const scope = SCOPES[opts.cwd && path.basename(opts.cwd)];
    if (args[0] === 'audit') {
      const text = audits[scope];
      return { status: 1, stdout: typeof text === 'function' ? text(bumped) : text };
    }
    if (cmd === 'git' && args[0] === 'reset' && resetFails) return { status: 1, stdout: '' };
    if (args[0] === 'install') return { status: installFails.includes(scope) ? 1 : 0, stdout: '' };
    if (cmd === 'git' && args[0] === 'ls-tree') return { status: 0, stdout: '100644 blob x\tf' };
    if (cmd === 'git' && args[0] === 'show') {
      const side = args[1].startsWith('HEAD:') ? before : after;
      return { status: showStatus, stdout: side[args[1].replace(/^(HEAD)?:/, '')] ?? '' };
    }
    if (args[0] === 'update') {
      const pkg = args[1].replace(/@\^.*$/, '');
      if (bumpFails.includes(pkg)) return { status: 1, stdout: '' };
      if (!keepVulnerable.includes(pkg)) bumped.add(`${scope}:${pkg}`);
      return { status: 0, stdout: '' };
    }
    if (cmd === 'git' && args[0] === 'diff' && args.includes('--name-only')) {
      return { status: 0, stdout: diff ?? 'rapitas-frontend/package.json\n' };
    }
    if (cmd === 'git' && args[0] === 'diff') return { status: 0, stdout: 'PATCH' };
    return { status: 0, stdout: '' };
  };
  return { exec, calls };
}
const frontendAudit = (advs) => (bumped) =>
  pnpmAudit(advs.filter((a) => !bumped.has(`frontend:${a.pkg}`)));
const clean = { frontend: CLEAN, desktop: CLEAN, backend: '{}' };
const withFrontend = (advs) => ({ ...clean, frontend: frontendAudit(advs) });

async function prep(w, extra = {}) {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'depfix-'));
  const files = extra.files ?? { read: () => null, write: () => {} };
  const result = await run.prepare({
    exec: w.exec,
    now: NOW,
    exceptions: [],
    out,
    files,
    ...extra,
  });
  return { ...result, out };
}

test('workflow triggers are schedule and manual only', () => {
  const on = workflow().on;
  assert.deepEqual(Object.keys(on).sort(), ['schedule', 'workflow_dispatch']);
  assert.equal(on.schedule.length, 1);
  assert.match(on.schedule[0].cron, /^\d+ \d+ \* \* \*$/);
});

test('top-level permissions are read-only', () => {
  assert.deepEqual(workflow().permissions, { contents: 'read' });
  assert.deepEqual(workflow().jobs.prepare.permissions ?? { contents: 'read' }, {
    contents: 'read',
  });
});

test('workflow checks out develop', () => {
  for (const job of Object.values(workflow().jobs)) {
    const checkout = job.steps.find((s) => String(s.uses).startsWith('actions/checkout@'));
    assert.equal(checkout.with.ref, 'develop');
    assert.equal(checkout.with['persist-credentials'], false);
  }
});

test('workflow serializes runs', () => {
  const c = workflow().concurrency;
  assert.ok(c.group);
  assert.equal(c['cancel-in-progress'], false);
});

test('workflow calls the runner prepare and publish subcommands', () => {
  const w = workflow();
  const cmds = (job) => w.jobs[job].steps.map((s) => String(s.run ?? ''));
  assert.ok(
    cmds('prepare').some((c) => c.includes('node scripts/security/dependency-fix-run.cjs prepare')),
  );
  assert.ok(
    cmds('publish').some((c) => c.includes('node scripts/security/dependency-fix-run.cjs publish')),
  );
  assert.equal(w.jobs.publish.needs, 'prepare');
});

test('publish job checks the token before any write step', () => {
  const w = workflow();
  const job = w.jobs.publish;
  assert.deepEqual(job.permissions, {
    contents: 'write',
    'pull-requests': 'write',
    issues: 'write',
  });
  const idx = (re) => job.steps.findIndex((s) => re.test(String(s.run ?? '')));
  const check = idx(/DEPENDENCY_FIX_TOKEN が設定されていない[\s\S]*exit 1/);
  const publish = idx(/dependency-fix-run\.cjs publish/);
  assert.ok(check >= 0 && check < publish, 'the token check must come before publish');
  assert.equal(
    job.steps.findIndex((s) => String(s.uses).startsWith('actions/checkout@')) < check,
    false,
    'nothing is fetched before the token is checked',
  );
  const text = JSON.stringify(w);
  assert.ok(text.includes('secrets.DEPENDENCY_FIX_TOKEN'));
  assert.ok(!text.includes('github.token') && !text.includes('secrets.GITHUB_TOKEN'));
  assert.equal(job.env, undefined);
});

test('prepare installs nothing with lifecycle scripts and holds no write token', () => {
  const text = JSON.stringify(workflow().jobs.prepare);
  assert.ok(!text.includes('DEPENDENCY_FIX_TOKEN'));
  assert.ok(text.includes('--ignore-scripts'));
});

test('label exists in labels.yml', () => {
  const labels = fs.readFileSync(path.join(ROOT, '.github/labels.yml'), 'utf8');
  assert.ok(labels.includes(`- name: ${run.LABEL}`));
  // Production entrance: labels-sync.yml reads labels.yml and runs when it changes.
  const sync = parseYaml(
    fs.readFileSync(path.join(ROOT, '.github/workflows/labels-sync.yml'), 'utf8'),
  );
  assert.ok(sync.on.push.paths.includes('.github/labels.yml'));
  const labeler = sync.jobs.sync.steps.find((s) =>
    String(s.uses).includes('ghaction-github-labeler'),
  );
  assert.equal(labeler.with['yaml-file'], '.github/labels.yml');
  assert.ok(sync.on.push.branches.includes('develop'));
});

test('scene G: empty audit output fails the run', async () => {
  const r = await prep(world({ audits: { ...clean, frontend: '' } }));
  assert.equal(r.exitCode, 1);
  assert.ok(!fs.existsSync(path.join(r.out, 'plan.json')));
});

test('scene G: non-JSON audit output fails the run', async () => {
  const r = await prep(world({ audits: { ...clean, desktop: 'not json' } }));
  assert.equal(r.exitCode, 1);
  assert.ok(!fs.existsSync(path.join(r.out, 'plan.json')));
});

test('scene A: no actionable alerts is a clean success', async () => {
  const w = world({ audits: clean });
  const r = await prep(w);
  assert.equal(r.exitCode, 0);
  assert.equal(r.plan.createPr, false);
  assert.equal(r.plan.closeIssue, true);
  assert.ok(!w.calls.some((c) => c.includes(' update ')));
});

test('scene B: multiple bumps go into one PR', async () => {
  const w = world({ audits: withFrontend([VITE, ZED]) });
  const r = await prep(w);
  assert.equal(r.exitCode, 0);
  assert.equal(r.plan.createPr, true);
  assert.equal(r.plan.bumps.length, 2);
  assert.equal(fs.readFileSync(path.join(r.out, 'fix.patch'), 'utf8'), 'PATCH');
  assert.ok(
    w.calls.includes('pnpm update vite@^7.3.8 --depth Infinity --lockfile-only --ignore-scripts'),
  );
});

test('scene C: cross-major fix goes to the issue', async () => {
  const w = world({ audits: withFrontend([BIG]) });
  const r = await prep(w);
  assert.equal(r.exitCode, 0);
  assert.equal(r.plan.createPr, false);
  assert.equal(r.plan.issueRows.length, 1);
  assert.ok(!w.calls.some((c) => c.includes(' update ')));
});

test('scene D: unexpired exception is ignored', async () => {
  const w = world({ audits: withFrontend([VITE]) });
  const exceptions = [
    { scope: 'frontend', ghsa: VITE.id, package: 'vite', reason: 'r', expires: '2027-01-01' },
  ];
  const r = await prep(w, { exceptions });
  assert.equal(r.plan.createPr, false);
  assert.equal(r.plan.issueRows.length, 0);
});

test('scene E: duplicate open PR is not recreated', async () => {
  const w = world({ audits: withFrontend([VITE]) });
  const r = await prep(w);
  const calls = [];
  const gh = (args) => {
    calls.push(args.join(' '));
    if (args[0] === 'pr' && args[1] === 'list') {
      return JSON.stringify([{ headRefName: r.plan.branch }]);
    }
    return '[]';
  };
  const env = { DEPENDENCY_FIX_TOKEN: 't', GITHUB_REPOSITORY: 'o/r' };
  const code = await run.publish({ env, exec: w.exec, gh, out: r.out });
  assert.equal(code, 0);
  assert.ok(!calls.some((c) => c.startsWith('pr create')));
});

test('scene F: residual alert moves to the issue', async () => {
  const w = world({ audits: withFrontend([VITE]), keepVulnerable: ['vite'] });
  const r = await prep(w);
  assert.equal(r.exitCode, 0);
  assert.equal(r.plan.createPr, false);
  assert.equal(r.plan.issueRows[0].reason, 'still-vulnerable-after-bump');
});

test('transitive-only bump failure falls back to issue', async () => {
  const r = await prep(world({ audits: withFrontend([VITE]), bumpFails: ['vite'] }));
  assert.equal(r.exitCode, 0);
  assert.equal(r.plan.createPr, false);
  assert.equal(r.plan.issueRows.length, 1);
});

test('diff outside manifests and lockfiles aborts', async () => {
  const w = world({ audits: withFrontend([VITE]), diff: 'rapitas-frontend/src/app.ts\n' });
  const r = await prep(w);
  // The bump is left to the issue; the run itself and the other updates survive.
  assert.equal(r.exitCode, 0);
  assert.equal(r.plan.createPr, false);
  assert.equal(r.plan.issueRows.length, 1);
});

test('checkDiffAllowed accepts only the per-package manifests, lockfiles and workspace files', () => {
  const ok = run.checkDiffAllowed([
    'rapitas-frontend/package.json',
    'rapitas-backend/bun.lock',
    'rapitas-desktop/pnpm-workspace.yaml',
  ]);
  assert.deepEqual(ok, { ok: true });
  const bad = ['package.json', 'rapitas-backend/pnpm-workspace.yaml', 'rapitas-frontend/src/a.ts'];
  assert.deepEqual(run.checkDiffAllowed(bad), { ok: false, offending: bad });
});

const lock = (...entries) =>
  `packages:\n\n${entries.map((e) => `  ${e}:\n    resolution: {}\n`).join('')}`;
const pkgJson = (deps) => JSON.stringify({ devDependencies: deps });

test('unrelated update inside an allowed file goes to the issue', async () => {
  const w = world({
    audits: withFrontend([VITE]),
    diff: 'rapitas-frontend/package.json\n',
    before: { 'rapitas-frontend/package.json': pkgJson({ vite: '^7.3.7', other: '1.0.0' }) },
    after: { 'rapitas-frontend/package.json': pkgJson({ vite: '^7.3.8', other: '2.0.0' }) },
  });
  const r = await prep(w);
  assert.equal(r.exitCode, 0);
  assert.equal(r.plan.createPr, false);
  assert.equal(r.plan.issueRows.length, 1);
  assert.equal(fs.readFileSync(path.join(r.out, 'fix.patch'), 'utf8'), '');
});

test('unrelated lockfile version change goes to the issue, the bumped package alone passes', async () => {
  const names = 'rapitas-frontend/pnpm-lock.yaml\n';
  const file = 'rapitas-frontend/pnpm-lock.yaml';
  const same = world({
    audits: withFrontend([VITE]),
    diff: names,
    before: { [file]: lock('vite@7.3.7', 'other@1.0.0') },
    after: { [file]: lock('vite@7.3.8', 'other@1.0.0', 'newdep@1.0.0') },
  });
  assert.equal((await prep(same)).plan.createPr, true);
  const moved = world({
    audits: withFrontend([VITE]),
    diff: names,
    before: { [file]: lock('vite@7.3.7', 'other@1.0.0') },
    after: { [file]: lock('vite@7.3.8', 'other@2.0.0') },
  });
  assert.equal((await prep(moved)).plan.createPr, false);
});

test('a failed frozen-lockfile install leaves the update to the issue', async () => {
  const w = world({ audits: withFrontend([VITE]), installFails: ['frontend'] });
  const r = await prep(w);
  assert.equal(r.plan.createPr, false);
  assert.equal(r.plan.issueRows.length, 1);
  assert.ok(w.calls.includes('pnpm install --frozen-lockfile --ignore-scripts'));
});

test('a failed tree restore stops the run without publishing a patch', async () => {
  const r = await prep(world({ audits: withFrontend([VITE]), resetFails: true }));
  assert.equal(r.exitCode, 1);
  assert.ok(!fs.existsSync(path.join(r.out, 'plan.json')));
  assert.ok(!fs.existsSync(path.join(r.out, 'fix.patch')));
});

test('a failed restore after scene F does not leak the excluded update into the patch', async () => {
  // vite stays vulnerable (round 1), so the second round restores again; that restore fails.
  const w = world({ audits: withFrontend([VITE, ZED]), keepVulnerable: ['vite'] });
  let resets = 0;
  const exec = (cmd, args, opts) => {
    if (cmd === 'git' && args[0] === 'reset' && ++resets === 2) return { status: 1, stdout: '' };
    return w.exec(cmd, args, opts);
  };
  const r = await prep({ exec });
  assert.equal(r.exitCode, 1);
  assert.ok(!fs.existsSync(path.join(r.out, 'fix.patch')));
});

test('workflow file parsing ignores CRLF', () => {
  const text = fs.readFileSync(
    path.join(ROOT, '.github/workflows/dependency-security-fix.yml'),
    'utf8',
  );
  assert.deepEqual(parseYaml(text.replace(/\r?\n/g, '\r\n')), parseYaml(text));
});

async function publishWith(token) {
  const r = await prep(world({ audits: withFrontend([VITE]) }));
  const ghCalls = [];
  const execCalls = [];
  const gh = (args) => (ghCalls.push(args.join(' ')), '[]');
  const exec = (c, a) => (execCalls.push([c, ...a].join(' ')), { status: 0, stdout: '' });
  const env = { DEPENDENCY_FIX_TOKEN: token, GITHUB_REPOSITORY: 'o/r' };
  let result;
  try {
    result = await run.publish({ env, exec, gh, out: r.out });
  } catch (e) {
    result = e;
  }
  return { result, ghCalls, execCalls };
}

test('empty token fails before any write', async () => {
  for (const token of ['', undefined, '   ']) {
    const { result, ghCalls, execCalls } = await publishWith(token);
    assert.ok(result instanceof Error);
    assert.ok(result.message.includes('DEPENDENCY_FIX_TOKEN が設定されていない'));
    assert.deepEqual(ghCalls, []);
    assert.deepEqual(execCalls, []);
  }
  assert.throws(() => run.requireToken({}), /DEPENDENCY_FIX_TOKEN が設定されていない/);
});

test('publish creates the PR and the issue with the token', async () => {
  const { result, ghCalls, execCalls } = await publishWith('tok');
  assert.equal(result, 0);
  assert.ok(execCalls.some((c) => c.startsWith('git apply')));
  assert.ok(ghCalls.some((c) => c.startsWith('pr create') && c.includes('--base develop')));
});

test('orphan branch is replaced on rerun', async () => {
  const r = await prep(world({ audits: withFrontend([VITE]) }));
  const execCalls = [];
  const exec = (c, a) => {
    execCalls.push([c, ...a].join(' '));
    return { status: 0, stdout: a[0] === 'ls-remote' ? `abc\trefs/heads/${r.plan.branch}\n` : '' };
  };
  const env = { DEPENDENCY_FIX_TOKEN: 't', GITHUB_REPOSITORY: 'o/r' };
  await run.publish({ env, exec, gh: () => '[]', out: r.out });
  assert.ok(execCalls.some((c) => c.startsWith('git push origin --delete')));
});

test('issue body keeps Japanese text', () => {
  const body = run.renderIssueBody([
    {
      ghsa: 'GHSA-aaaa-bbbb-cccc',
      pkg: 'パッケージ',
      installedVersion: '2.1.0',
      fixedVersion: '3.0.0',
      scope: 'frontend',
      reason: '別メジャー | 版',
    },
  ]);
  assert.ok(body.includes('パッケージ') && body.includes('別メジャー \\| 版'));
  assert.ok(body.includes('| 通知番号 | パッケージ | 入っている版 | 修正版 | scope |'));
});

test('issue reconcile is idempotent', () => {
  const calls = [];
  const rows = [
    {
      ghsa: 'G',
      pkg: 'p',
      installedVersion: '1.0.0',
      fixedVersion: null,
      scope: 'backend',
      reason: 'r',
    },
  ];
  const gh = (args) => {
    calls.push(args.join(' '));
    return args[1] === 'list' ? JSON.stringify([{ number: 7, title: run.TITLE }]) : '';
  };
  const plan = { issueRows: rows, closeIssue: false };
  run.reconcileIssue({ repo: 'o/r', plan, gh });
  run.reconcileIssue({ repo: 'o/r', plan, gh });
  assert.equal(calls.filter((c) => c.startsWith('issue edit 7')).length, 2);
  assert.ok(!calls.some((c) => c.startsWith('issue create')));
  run.reconcileIssue({ repo: 'o/r', plan: { issueRows: [], closeIssue: true }, gh });
  assert.ok(calls.some((c) => c.startsWith('issue close 7')));
});
