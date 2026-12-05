/**
 * tauri-relevance tests
 *
 * Pins which changes run the heavy Tauri build, the CLI against throwaway git
 * repositories, and the wiring of `tauri-build.yml` to the script's output.
 */
'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { isRelevant, decide } = require('./tauri-relevance.cjs');
const { parseYaml } = require('../gates/workflow-yaml.cjs');

const SCRIPT = path.join(__dirname, 'tauri-relevance.cjs');
const WORKFLOW = path.join(__dirname, '..', '..', '.github', 'workflows', 'tauri-build.yml');

// NOTE: Written out here instead of imported from the module, so that dropping
// an entry from the module's list turns this test red.
const RELEVANT = [
  'rapitas-desktop/src-tauri/src/main.rs',
  'rapitas-desktop/pnpm-workspace.yaml',
  'rapitas-backend/prisma/schema/task.prisma',
  'Cargo.toml',
  'some/dir/Cargo.lock',
  'package.json',
  'rapitas-backend/package.json',
  'package-lock.json',
  'rapitas-frontend/pnpm-lock.yaml',
  'yarn.lock',
  'rapitas-backend/bun.lock',
  'bun.lockb',
  '.github/workflows/tauri-build.yml',
  'scripts/ci/tauri-relevance.cjs',
  'rapitas-backend/index.ts',
  'rapitas-backend/prisma.config.ts',
  'rapitas-backend/scripts/generate-sqlite-init-sql.cjs',
  'rapitas-backend/scripts/generate-sqlite-prisma-schema.cjs',
  'rapitas-frontend/next.config.ts',
  'rapitas-frontend/scripts/prepare-tauri-build.js',
  'rapitas-frontend/pnpm-workspace.yaml',
  'rapitas-frontend/tsconfig.json',
  'rapitas-frontend/postcss.config.mjs',
  'scripts/install-ci-system-deps.sh',
  'tsconfig.base.json',
];

const UNRELATED = [
  'docs/a.md',
  'rapitas-backend/services/workflow/a.ts',
  'rapitas-backend/routes/index.ts',
  'rapitas-frontend/src/app/page.tsx',
  // Look-alike names that must not match by substring.
  'docs/package.json.md',
  'rapitas-desktop-notes/a.txt',
  'rapitas-backend/prisma-notes.md',
  'docs/tsconfig.base.json',
  '.github/workflows/test-lint.yml',
];

test('every listed path is relevant and triggers a full build', () => {
  for (const file of RELEVANT) {
    assert.strictEqual(isRelevant(file), true, file);
    assert.strictEqual(decide('pull_request', () => [file]).build, true, file);
  }
});

test('a pull request touching only unrelated paths skips the build', () => {
  for (const file of UNRELATED) assert.strictEqual(isRelevant(file), false, file);
  assert.strictEqual(decide('pull_request', () => UNRELATED).build, false);
});

test('one listed path among unrelated ones triggers a full build and is named', () => {
  const verdict = decide('pull_request', () => ['docs/a.md', 'rapitas-backend/index.ts']);
  assert.strictEqual(verdict.build, true);
  assert.match(verdict.reason, /rapitas-backend\/index\.ts/);
});

test('events other than pull_request always build without reading the diff', () => {
  // Branch and tag pushes share the event name `push`.
  for (const event of ['push', 'workflow_dispatch', '', undefined]) {
    let calls = 0;
    const verdict = decide(event, () => {
      calls++;
      return ['docs/a.md'];
    });
    assert.strictEqual(verdict.build, true, String(event));
    assert.strictEqual(calls, 0, String(event));
  }
});

test('an empty or unreadable diff builds', () => {
  assert.strictEqual(decide('pull_request', () => []).build, true);
  const verdict = decide('pull_request', () => {
    throw new Error('boom');
  });
  assert.strictEqual(verdict.build, true);
  assert.match(verdict.reason, /boom/);
});

/**
 * Environment isolated from the surrounding repository and the user's git config.
 *
 * @param {string} home - Scratch directory / 作業用ディレクトリ
 * @returns {Record<string, string>} Child environment / 子プロセスの環境
 */
function cleanEnv(home) {
  // Inherited GIT_* (set inside hooks) would point git at the real repository.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(GIT_|GITHUB_)/i.test(key)),
  );
  const config = path.join(home, 'gitconfig');
  fs.writeFileSync(config, '');
  return {
    ...env,
    GIT_CONFIG_GLOBAL: config,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CEILING_DIRECTORIES: home,
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
}

/** Run `body` with a scratch directory holding an initialised repository. */
function withRepo(body) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tauri-relevance-'));
  try {
    const env = cleanEnv(home);
    const repo = path.join(home, 'repo');
    fs.mkdirSync(repo);
    const git = (...args) => execFileSync('git', args, { cwd: repo, env, stdio: 'pipe' });
    const write = (file, content) => {
      fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
      fs.writeFileSync(path.join(repo, file), content);
    };
    const commit = (message) => {
      git('add', '-A');
      git('commit', '-q', '-m', message);
    };
    git('init', '-q');
    git('symbolic-ref', 'HEAD', 'refs/heads/base');
    write('rapitas-desktop/keep.txt', 'kept content\nfor rename detection\n');
    commit('base');
    body({ home, repo, env, git, write, commit });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

/** Merge a topic branch into base, as the checkout of a pull request does. */
function mergeTopic({ git, commit }, change) {
  git('checkout', '-q', '-b', 'topic');
  change();
  commit('topic');
  git('checkout', '-q', 'base');
  git('merge', '-q', '--no-ff', '-m', 'merge', 'topic');
}

/** Run the CLI in `cwd` and return what it wrote to GITHUB_OUTPUT. */
function runCli({ home, env }, cwd, eventName = 'pull_request') {
  const output = path.join(home, 'github-output');
  fs.writeFileSync(output, 'earlier=1\n');
  const result = spawnSync(process.execPath, [SCRIPT], {
    cwd,
    env: { ...env, GITHUB_EVENT_NAME: eventName, GITHUB_OUTPUT: output },
    encoding: 'utf8',
  });
  assert.strictEqual(result.status, 0, result.stderr);
  return fs.readFileSync(output, 'utf8');
}

test('CLI appends build=false for an unrelated pull request and build=true on push', () => {
  withRepo((ctx) => {
    mergeTopic(ctx, () => ctx.write('docs/a.md', 'a'));
    assert.strictEqual(runCli(ctx, ctx.repo), 'earlier=1\nbuild=false\n');
    assert.strictEqual(runCli(ctx, ctx.repo, 'push'), 'earlier=1\nbuild=true\n');
  });
});

test('CLI builds for a listed change with a non-ASCII file name', () => {
  withRepo((ctx) => {
    mergeTopic(ctx, () => ctx.write('rapitas-desktop/日本語 メモ.txt', 'a'));
    assert.strictEqual(runCli(ctx, ctx.repo), 'earlier=1\nbuild=true\n');
  });
});

test('CLI builds when a listed file is renamed out of the list', () => {
  withRepo((ctx) => {
    mergeTopic(ctx, () => {
      fs.mkdirSync(path.join(ctx.repo, 'docs'));
      ctx.git('mv', 'rapitas-desktop/keep.txt', 'docs/keep.txt');
    });
    assert.strictEqual(runCli(ctx, ctx.repo), 'earlier=1\nbuild=true\n');
  });
});

test('CLI builds when the diff cannot be trusted', () => {
  withRepo((ctx) => {
    // Parentless commit.
    assert.strictEqual(runCli(ctx, ctx.repo), 'earlier=1\nbuild=true\n');
    // Not a merge commit: HEAD^1 would only cover the last commit.
    ctx.write('docs/a.md', 'a');
    ctx.commit('plain');
    assert.strictEqual(runCli(ctx, ctx.repo), 'earlier=1\nbuild=true\n');
    // Not a git repository.
    const outside = path.join(ctx.home, 'outside');
    fs.mkdirSync(outside);
    assert.strictEqual(runCli(ctx, outside), 'earlier=1\nbuild=true\n');
  });
});

const CONDITION = "steps.relevance.outputs.build != 'false'";
const workflow = () => parseYaml(fs.readFileSync(WORKFLOW, 'utf8'));

test('workflow has no path filter and no job-level if on build', () => {
  const doc = workflow();
  for (const event of ['push', 'pull_request']) {
    assert.ok(doc.on[event], event);
    assert.strictEqual('paths' in doc.on[event], false, event);
    assert.strictEqual('paths-ignore' in doc.on[event], false, event);
  }
  assert.strictEqual('if' in doc.jobs.build, false);
});

test('workflow checks out two commits, then detects relevance unconditionally', () => {
  const [checkout, detect] = workflow().jobs.build.steps;
  assert.match(checkout.uses, /^actions\/checkout@/);
  // Numbers stay strings in parseYaml.
  assert.strictEqual(checkout.with['fetch-depth'], '2');
  assert.strictEqual(checkout.with['persist-credentials'], false);
  assert.strictEqual('if' in checkout, false);
  assert.strictEqual(detect.id, 'relevance');
  assert.strictEqual(detect.run, 'node scripts/ci/tauri-relevance.cjs');
  assert.strictEqual('if' in detect, false);
});

test('every later build step is gated on the relevance output', () => {
  const steps = workflow().jobs.build.steps.slice(2);
  assert.ok(steps.length >= 30, `only ${steps.length} steps`);
  for (const step of steps) {
    const condition = String(step.if ?? '').replace(/^always\(\) && /, '');
    assert.ok(
      condition === CONDITION || condition.startsWith(`${CONDITION} && `),
      `${step.name}: ${step.if}`,
    );
    // `a && b || c` would run regardless of the relevance verdict.
    assert.strictEqual(condition.includes('||'), false, step.name);
  }
});
