/**
 * quality-gates.test
 *
 * node:test coverage for the quality-gates check: every rejection rule, the
 * protection payload, and the real tree (which must pass, with a pinned list of
 * required names). The YAML reader and matrix expansion are in gates-matrix.test.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseYaml } = require('./workflow-yaml.cjs');
const { reportedNames, checkGates, protectionPayload } = require('./gates-model.cjs');
const { run } = require('./quality-gates.cjs');

const TODAY = '2026-11-03';
const PR_WORKFLOW = `
name: CI
on:
  pull_request:
    branches: [main, develop]
jobs:
  lint:
    name: Lint Code
    runs-on: ubuntu-latest
  build:
    name: Build (\${{ matrix.platform }})
    strategy:
      matrix:
        include:
          - platform: 'ubuntu-latest'
            target: x86
          - platform: 'macos-latest'
            target: arm
          - platform: macos-latest
            target: x86
    runs-on: \${{ matrix.platform }}
`;

function gatesWith(...checks) {
  return { protectedBranches: ['main', 'develop'], alwaysClassify: [], checks };
}
const entry = (name, job, mode = 'required', extra = {}) => ({
  name,
  workflow: 'ci.yml',
  job,
  mode,
  reason: 'test',
  ...extra,
});
const ALL_CI = [
  entry('Lint Code', 'lint'),
  entry('Build (ubuntu-latest)', 'build'),
  entry('Build (macos-latest)', 'build'),
];

test('matrix: name expressions expand per combination and duplicates collapse', () => {
  const wf = parseYaml(PR_WORKFLOW);
  assert.deepEqual(reportedNames('build', wf.jobs.build), [
    'Build (ubuntu-latest)',
    'Build (macos-latest)',
  ]);
});

test('the fixture passes when every job is classified', () => {
  const { errors } = checkGates(
    gatesWith(...ALL_CI),
    { 'ci.yml': parseYaml(PR_WORKFLOW) },
    { today: TODAY },
  );
  assert.deepEqual(errors, []);
});

test('phantom name: an entry no job reports fails', () => {
  const gates = gatesWith(...ALL_CI, entry('Build (windows-latest)', 'build'));
  const { errors } = checkGates(gates, { 'ci.yml': parseYaml(PR_WORKFLOW) }, { today: TODAY });
  assert.equal(errors.length, 1);
  assert.match(errors[0], /"Build \(windows-latest\)".*not this name/);
});

test('phantom job key fails and says where the name is really reported', () => {
  const gates = gatesWith(entry('Lint Code', 'lint-old'), ...ALL_CI.slice(1));
  const { errors } = checkGates(gates, { 'ci.yml': parseYaml(PR_WORKFLOW) }, { today: TODAY });
  assert.match(errors[0], /no job "lint-old".*reported by ci\.yml#lint/);
});

test('a required entry in a path-filtered workflow is rejected', () => {
  const wf = parseYaml(
    PR_WORKFLOW.replace(
      'branches: [main, develop]',
      "branches: [main, develop]\n    paths: ['src/**']",
    ),
  );
  const { errors } = checkGates(gatesWith(...ALL_CI), { 'ci.yml': wf }, { today: TODAY });
  assert.ok(
    errors.some((e) => /"Lint Code" \(required\).*"paths" filter/.test(e)),
    errors.join('\n'),
  );
});

test('the same path-filtered job is accepted as conditional', () => {
  const wf = parseYaml(
    PR_WORKFLOW.replace(
      'branches: [main, develop]',
      "branches: [main, develop]\n    paths: ['src/**']",
    ),
  );
  const gates = gatesWith(...ALL_CI.map((c) => ({ ...c, mode: 'conditional' })));
  assert.deepEqual(checkGates(gates, { 'ci.yml': wf }, { today: TODAY }).errors, []);
});

test('a required entry whose job is continue-on-error is rejected', () => {
  const wf = parseYaml(
    PR_WORKFLOW.replace(
      '    runs-on: ubuntu-latest',
      '    runs-on: ubuntu-latest\n    continue-on-error: true',
    ),
  );
  const { errors } = checkGates(gatesWith(...ALL_CI), { 'ci.yml': wf }, { today: TODAY });
  assert.deepEqual(errors, [
    '"Lint Code" (required): job "lint" is continue-on-error — it cannot block',
  ]);
});

test('a required entry whose job has a job-level if: is rejected', () => {
  const wf = parseYaml(
    PR_WORKFLOW.replace(
      '    runs-on: ubuntu-latest',
      "    runs-on: ubuntu-latest\n    if: github.ref == 'refs/heads/main'",
    ),
  );
  const { errors } = checkGates(gatesWith(...ALL_CI), { 'ci.yml': wf }, { today: TODAY });
  assert.match(errors[0], /job-level if:/);
});

test('a required entry on a workflow whose branches miss develop is rejected', () => {
  const wf = parseYaml(PR_WORKFLOW.replace('branches: [main, develop]', 'branches: [main]'));
  const { errors } = checkGates(gatesWith(...ALL_CI), { 'ci.yml': wf }, { today: TODAY });
  assert.ok(errors.every((e) => /does not include "develop"/.test(e)) && errors.length === 3);
});

test('an unclassified job in a PR workflow fails', () => {
  const gates = gatesWith(ALL_CI[0], ALL_CI[1]);
  const { errors } = checkGates(gates, { 'ci.yml': parseYaml(PR_WORKFLOW) }, { today: TODAY });
  assert.deepEqual(errors, [
    'unclassified job: "Build (macos-latest)" (ci.yml#build) — add it to .github/quality-gates.json as required, conditional or advisory',
  ]);
});

test('an advisory entry past its expires date fails; today and later pass', () => {
  const run = (expires) =>
    checkGates(
      gatesWith(entry('Lint Code', 'lint', 'advisory', { expires }), ...ALL_CI.slice(1)),
      { 'ci.yml': parseYaml(PR_WORKFLOW) },
      { today: TODAY },
    ).errors;
  assert.match(run('2026-11-02')[0], /expired on 2026-11-02/);
  assert.deepEqual(run(TODAY), []);
  assert.deepEqual(run('2027-01-01'), []);
});

test('schema: bad mode, duplicate name and expires on a non-advisory entry fail', () => {
  const gates = gatesWith(
    entry('Lint Code', 'lint', 'blocking'),
    entry('Lint Code', 'lint', 'required', { expires: '2027-01-01' }),
  );
  const { errors } = checkGates(gates, {}, { today: TODAY });
  assert.ok(errors.some((e) => /"mode" must be/.test(e)));
  assert.ok(errors.some((e) => /duplicate name/.test(e)));
  assert.ok(errors.some((e) => /"expires" is only meaningful on advisory/.test(e)));
});

test('protection payload lists exactly the required entries', () => {
  const gates = gatesWith(
    entry('A', 'a'),
    entry('B', 'b', 'conditional'),
    entry('C', 'c', 'advisory'),
    entry('D', 'd'),
  );
  assert.deepEqual(protectionPayload(gates, { strict: false, enforceAdmins: true }), {
    required_status_checks: { strict: false, contexts: ['A', 'D'] },
    enforce_admins: true,
    required_pull_request_reviews: null,
    restrictions: null,
  });
});

const SECURITY_REQUIRED = [
  'security / secret-scan / gitleaks',
  'security / workflow-lint / actionlint',
  'security / workflow-lint / zizmor',
];

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const REAL_GATES = path.join(REPO_ROOT, '.github', 'quality-gates.json');

test('real tree: the committed gates file passes --check', () => {
  assert.equal(run(['--check', '--today', TODAY]), 0);
});

// 2026-11-03: Route Regression and Frozen Install Verification promoted (25/25
// green on the last 25 merged develop PRs); branch protection updated to match.
// 2026-12-02: Build (macos-latest) became conditional (push and tags only).
// 2026-12-05: CodeQL Analysis (typescript) removed (same analysis as javascript).
// 2026-12-18: Browser E2E added — branch protection already required it on develop and
// main, and the stale advisory entry's expiry turned every PR red on 2026-12-17.
// 2026-12-23: security gitleaks / actionlint / zizmor promoted (25/25 green on the
// last 25 merged develop PRs); osv-scanner stays advisory under "security".
test('real tree: the required entries are exactly these 19 contexts', () => {
  const gates = JSON.parse(fs.readFileSync(REAL_GATES, 'utf8'));
  const required = gates.checks
    .filter((c) => c.mode === 'required')
    .map((c) => c.name)
    .sort();
  assert.deepEqual(required, [
    'Browser E2E',
    'Build (ubuntu-latest)',
    'Build (windows-latest)',
    'Check Frontend',
    'Check Rust Code',
    'Check Rust Code (Windows)',
    'CodeQL Analysis (javascript)',
    'Dependency Security Check',
    'Frozen Install Verification',
    'Lint Code',
    'NPM Security Audit',
    'Route Regression',
    'Rust Security Audit',
    'Secret scanning',
    'Test Backend',
    'Test SQLite Compatible Suite',
    ...SECURITY_REQUIRED,
  ]);
});

test('real tree: a misspelled required name in a scratch copy turns --check red', () => {
  const gates = JSON.parse(fs.readFileSync(REAL_GATES, 'utf8'));
  gates.checks.find((c) => c.name === 'Test Backend').name = 'Test Backnd';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quality-gates-'));
  const scratch = path.join(dir, 'quality-gates.json');
  fs.writeFileSync(scratch, JSON.stringify(gates));
  const errors = [];
  const original = console.error;
  console.error = (...args) => errors.push(args.join(' '));
  try {
    assert.equal(run(['--check', '--gates', scratch, '--today', TODAY]), 1);
  } finally {
    console.error = original;
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const text = errors.join('\n');
  assert.match(text, /"Test Backnd" \(required\)/);
  assert.match(text, /unclassified job: "Test Backend"/);
});

test('real tree: the protection body carries the required security children', () => {
  let out = '';
  const { write } = process.stdout;
  const errWrite = process.stderr.write;
  process.stdout.write = (chunk) => ((out += chunk), true);
  process.stderr.write = () => true;
  try {
    assert.equal(run(['--print-protection', 'develop']), 0);
  } finally {
    process.stdout.write = write;
    process.stderr.write = errWrite;
  }
  const { contexts } = JSON.parse(out).required_status_checks;
  for (const name of SECURITY_REQUIRED) assert.ok(contexts.includes(name), name);
  assert.ok(!contexts.includes('security'));
  assert.ok(!contexts.some((name) => name.includes('osv-scanner')));
});

/** Run --check against a scratch copy of the real gates file. */
function checkScratch(mutate) {
  const gates = JSON.parse(fs.readFileSync(REAL_GATES, 'utf8'));
  mutate(gates);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quality-gates-'));
  const scratch = path.join(dir, 'quality-gates.json');
  fs.writeFileSync(scratch, JSON.stringify(gates));
  const errors = [];
  const original = console.error;
  console.error = (...args) => errors.push(args.join(' '));
  try {
    const code = run(['--check', '--gates', scratch, '--today', TODAY]);
    return { code, text: errors.join('\n') };
  } finally {
    console.error = original;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('reusable: a misspelled required child name turns --check red', () => {
  const { code, text } = checkScratch((gates) => {
    gates.checks.find((c) => c.name === 'security / workflow-lint / zizmor').name =
      'security / workflow-lint / zizmr';
  });
  assert.equal(code, 1);
  assert.match(text, /"security \/ workflow-lint \/ zizmr" \(required\).*not this name/);
});

const USES = 'o/kit/.github/workflows/security.yml@v1';
const CALLER_WORKFLOW = `
on:
  pull_request:
jobs:
  security:
    uses: ${USES}
`;
const CHILDREN = ['lint / a', 'scan / b'];

function checkCaller(checks, declared = { [USES]: CHILDREN }, yaml = CALLER_WORKFLOW) {
  const gates = { ...gatesWith(...checks), reusableWorkflowJobs: declared };
  return checkGates(gates, { 'ci.yml': parseYaml(yaml) }, { today: TODAY }).errors;
}
const CHILD_ENTRIES = [
  entry('security / lint / a', 'security'),
  entry('security / scan / b', 'security', 'advisory'),
];

test('reusable: an undeclared child name fails', () => {
  for (const declared of [{}, { 'o/other@v1': CHILDREN }]) {
    const errors = checkCaller(CHILD_ENTRIES.slice(0, 1), declared);
    assert.ok(
      errors.some((e) => /"security \/ lint \/ a".*reusableWorkflowJobs/.test(e)),
      errors.join('\n'),
    );
  }
});

test('reusable: an empty declaration is a schema error', () => {
  for (const declared of [{ [USES]: [] }, { [USES]: [' '] }, { [USES]: 'lint / a' }, []]) {
    const errors = checkCaller(CHILD_ENTRIES, declared);
    assert.ok(
      errors.some((e) => /^"?reusableWorkflowJobs/.test(e)),
      errors.join('\n'),
    );
  }
});

test('reusable: a changed uses ref invalidates the child names', () => {
  assert.deepEqual(checkCaller(CHILD_ENTRIES), []);
  const errors = checkCaller(CHILD_ENTRIES, undefined, CALLER_WORKFLOW.replace('@v1', '@v2'));
  assert.ok(
    errors.some((e) => /"security \/ lint \/ a".*reusableWorkflowJobs/.test(e)),
    errors.join('\n'),
  );
});

test('reusable: the bare caller name cannot block', () => {
  for (const mode of ['required', 'conditional']) {
    const errors = checkCaller([entry('security', 'security', mode)]);
    assert.equal(errors.length, 1, errors.join('\n'));
    assert.match(errors[0], new RegExp(`"security" \\(${mode}\\).*bare`));
  }
});

test('reusable: the advisory caller entry covers its children', () => {
  const bare = entry('security', 'security', 'advisory');
  assert.deepEqual(checkCaller([bare]), []);
  assert.deepEqual(checkCaller([bare, CHILD_ENTRIES[0]]), []);
});

test('reusable: without it every declared child must be classified', () => {
  const errors = checkCaller(CHILD_ENTRIES.slice(0, 1));
  assert.equal(errors.length, 1, errors.join('\n'));
  assert.match(errors[0], /unclassified job: "security \/ scan \/ b"/);
});

test('a job with no body is reported as unclassified instead of crashing', () => {
  const { errors } = checkGates(
    gatesWith(),
    { 'ci.yml': { on: 'pull_request', jobs: { x: null } } },
    { today: TODAY },
  );
  assert.match(errors[0], /unclassified job: "x"/);
});
