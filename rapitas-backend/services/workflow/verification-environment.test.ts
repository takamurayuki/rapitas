/**
 * verification-environment — what must be unchanged for a pass to be reused
 *
 * Covers the composition of environmentId, each collector against real files,
 * and the import closure that identifies the verification code itself.
 */
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { withCommandEvidence, type CommandEvidence } from '../agents/verification/command-evidence';

const createLogger = () => ({
  info: () => {},
  warn: () => {},
  debug: () => {},
  error: () => {},
});
mock.module('../../config/logger', () => ({ createLogger, logger: createLogger() }));
let taskRow: unknown = null;
let themeRow: unknown = null;
mock.module('../../config', () => ({
  createLogger,
  prisma: {
    task: { findUnique: async () => taskRow },
    theme: { findFirst: async () => themeRow },
  },
}));
mock.module('../task/task-resolver', () => ({ resolvePreferredBaseBranch: async () => 'develop' }));

const { computeEnvironmentId, computeEnvironmentSnapshot, environmentProbes, toolHost } =
  await import('./verification-environment');
const { createCodeIdentity, verificationCodeIdentity } =
  await import('./verification-code-identity');

const COMPONENTS = ['code', 'dependencies', 'tools', 'env', 'base', 'settings'] as const;
const realProbes = { ...environmentProbes };
const realHost = { ...toolHost };
const REPO = resolve(import.meta.dir, '..', '..', '..');
const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'rapitas-env-id-'));
  dirs.push(dir);
  return dir;
}

function put(root: string, path: string, content: string): void {
  mkdirSync(resolve(root, path, '..'), { recursive: true });
  writeFileSync(join(root, path), content);
}

/** A directory the real project listing (git ls-files) works in. */
function tempRepo(): string {
  const dir = tempDir();
  Bun.spawnSync(['git', 'init', '-q'], { cwd: dir });
  return dir;
}

/**
 * Replaces process access only, so the real collector runs. A version can be
 * set per directory with the key `tool@directory`.
 */
function fakeTools(projects: string[] = ['']) {
  const versions: Record<string, string> = {};
  const asked: Array<{ tool: string; cwd: string }> = [];
  const answer = async (tool: string, cwd: string) => {
    asked.push({ tool, cwd });
    const version = versions[`${tool}@${basename(cwd)}`] ?? versions[tool] ?? '1.0.0';
    return { code: 0, stdout: `${version}\n`, stderr: '' };
  };
  toolHost.which = (name) => `/tools/${basename(name)}`;
  toolHost.runDirect = (file, _args, cwd) => answer(basename(file), cwd);
  toolHost.run = (command, cwd) => answer(command.split(' ')[0]!, cwd);
  toolHost.listProjectDirs = async () => projects;
  return { versions, asked, count: (tool: string) => asked.filter((a) => a.tool === tool).length };
}

/** Runs `fn` with the launch rewrite production applies (skipped under NODE_ENV=test). */
async function asInProduction<T>(fn: () => Promise<T>): Promise<T> {
  const mode = process.env.NODE_ENV;
  delete process.env.NODE_ENV;
  try {
    return await fn();
  } finally {
    process.env.NODE_ENV = mode;
  }
}

beforeEach(() => {
  taskRow = { forbiddenChangeOverride: false, theme: { runtimeConfigJson: null } };
  themeRow = null;
});
afterEach(() => {
  Object.assign(environmentProbes, realProbes);
  Object.assign(toolHost, realHost);
});
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe('computeEnvironmentId', () => {
  function fakeProbes() {
    for (const name of COMPONENTS) environmentProbes[name] = async () => `${name}-1`;
  }

  test('each component changes the id', async () => {
    fakeProbes();
    const base = await computeEnvironmentId(1, 'wt');
    expect(base).toMatch(/^[0-9a-f]{64}$/);
    expect(await computeEnvironmentId(1, 'wt')).toBe(base);
    for (const name of COMPONENTS) {
      fakeProbes();
      environmentProbes[name] = async () => `${name}-2`;
      expect(await computeEnvironmentId(1, 'wt')).not.toBe(base);
    }
  });

  test('a failing probe yields null', async () => {
    for (const name of COMPONENTS) {
      fakeProbes();
      environmentProbes[name] = async () => {
        throw new Error('unavailable');
      };
      expect(await computeEnvironmentId(1, 'wt')).toBeNull();
      environmentProbes[name] = async () => null;
      expect(await computeEnvironmentId(1, 'wt')).toBeNull();
    }
  });

  test('computes a non-null id on a real worktree', async () => {
    environmentProbes.settings = async () => 'settings-1';
    const first = await computeEnvironmentId(1, REPO);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(await computeEnvironmentId(1, REPO)).toBe(first);
  }, 60_000);
});

describe('computeEnvironmentSnapshot', () => {
  function fakeProbes() {
    for (const name of COMPONENTS) environmentProbes[name] = async () => `${name}-1`;
  }

  test('carries one hash per component and the same id as computeEnvironmentId', async () => {
    fakeProbes();
    const snapshot = await computeEnvironmentSnapshot(1, 'wt');
    expect(Object.keys(snapshot!.parts).sort()).toEqual([
      'base',
      'code',
      'dependencies',
      'env',
      'settings',
      'tools',
    ]);
    for (const hash of Object.values(snapshot!.parts)) expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(await computeEnvironmentId(1, 'wt')).toBe(snapshot!.id);
  });

  test.each([...COMPONENTS])('changing only %s changes only that hash', async (name) => {
    fakeProbes();
    const before = (await computeEnvironmentSnapshot(1, 'wt'))!.parts;
    environmentProbes[name] = async () => `${name}-2`;
    const after = (await computeEnvironmentSnapshot(1, 'wt'))!.parts;
    const changed = COMPONENTS.filter((c) => before[c] !== after[c]);
    expect(changed).toEqual([name]);
  });

  test('returns null when one component is unidentified', async () => {
    fakeProbes();
    environmentProbes.tools = async () => null;
    expect(await computeEnvironmentSnapshot(1, 'wt')).toBeNull();
  });

  test('never exposes a raw environment value', async () => {
    fakeProbes();
    const secret = 'sk-secret-value-1234567890';
    environmentProbes.env = async () => JSON.stringify([['RAPITAS_SECRET', secret]]);
    const snapshot = await computeEnvironmentSnapshot(1, 'wt');
    expect(JSON.stringify(snapshot!.parts)).not.toContain(secret);
  });
});

describe('collectors', () => {
  test('dependencies follow package versions, env files and generated schemas', async () => {
    const root = tempRepo();
    put(root, 'node_modules/a/package.json', '{"version":"1.0.0"}');
    put(root, 'app/node_modules/@scope/b/package.json', '{"version":"1.0.0"}');
    const read = () => environmentProbes.dependencies(1, root);
    const changes: Array<[string, string]> = [
      ['node_modules/a/package.json', '{"version":"1.0.1"}'],
      ['app/node_modules/@scope/b/package.json', '{"version":"2.0.0"}'],
      ['node_modules/.pnpm/lock.yaml', 'lockfileVersion: 9'],
      ['node_modules/.package-lock.json', '{"lockfileVersion":3}'],
      ['app/generated/client/schema.prisma', 'model A {}'],
      ['app/.env', 'KEY=1'],
      ['.env.local', 'KEY=2'],
    ];
    let previous = await read();
    for (const [path, content] of changes) {
      put(root, path, content);
      const next = await read();
      expect(next).not.toBe(previous);
      previous = next;
    }
    expect(previous).not.toContain('KEY=');
  }, 60_000); // each read lists the projects with a real git process

  test('dependencies include nested projects and nested modules', async () => {
    const root = tempRepo();
    put(root, 'apps/web/package.json', '{}');
    put(root, 'node_modules/a/package.json', '{"version":"1.0.0"}');
    const read = () => environmentProbes.dependencies(1, root);
    let previous = await read();
    for (const [path, content] of [
      ['apps/web/node_modules/c/package.json', '{"version":"1.0.0"}'],
      ['apps/web/node_modules/c/package.json', '{"version":"2.0.0"}'],
      ['apps/web/.env', 'KEY=1'],
      ['node_modules/a/node_modules/b/package.json', '{"version":"1.0.0"}'],
      ['node_modules/a/node_modules/b/package.json', '{"version":"2.0.0"}'],
    ] as const) {
      put(root, path, content);
      const next = await read();
      expect(next).not.toBe(previous);
      previous = next;
    }
  }, 60_000);

  test('a directory that holds no dependency state does not change the id', async () => {
    const root = tempRepo();
    put(root, 'node_modules/a/package.json', '{"version":"1.0.0"}');
    const before = await environmentProbes.dependencies(1, root);
    put(root, 'coverage/lcov.info', 'output a run leaves behind');
    expect(await environmentProbes.dependencies(1, root)).toBe(before);
  }, 60_000);

  test('a missing worktree yields null', async () => {
    environmentProbes.settings = async () => 'settings-1';
    expect(await computeEnvironmentId(1, join(tempDir(), 'gone'))).toBeNull();
  });

  test('tools include the OS and mark an uninstalled gitleaks as absent', async () => {
    fakeTools();
    toolHost.which = (name) => (name === 'gitleaks' ? null : `/tools/${name}`);
    const value = await environmentProbes.tools(1, 'absent-gitleaks');
    expect(value).toContain('gitleaks=absent');
    expect(value).toContain(process.platform);
  });

  test('a version command that fails is not mistaken for an absent tool', async () => {
    fakeTools();
    const broken = async () => ({ code: 1, stdout: '', stderr: 'broken' });
    toolHost.run = broken;
    toolHost.runDirect = broken;
    await expect(environmentProbes.tools(1, 'broken-tools')).rejects.toThrow();
  });

  test.each([
    {
      name: 'times out',
      result: { code: 124, stdout: '', stderr: '', failure: 'timeout' as const },
    },
    { name: 'prints nothing', result: { code: 0, stdout: '  \n', stderr: '' } },
  ])(
    'a version command that times out or prints nothing yields null: $name',
    async ({ result }) => {
      fakeTools();
      toolHost.run = async () => result;
      toolHost.runDirect = async () => result;
      for (const other of ['dependencies', 'settings', 'base'] as const) {
        environmentProbes[other] = async () => other;
      }
      expect(await computeEnvironmentId(1, 'wt')).toBeNull();
    },
  );

  test('re-reads a tool version that changed within one process', async () => {
    const { versions } = fakeTools();
    for (const other of ['dependencies', 'settings', 'base'] as const) {
      environmentProbes[other] = async () => other;
    }
    versions.pnpm = '9.0.0';
    const before = await computeEnvironmentId(1, 'wt');
    versions.pnpm = '10.0.0';
    expect(before).not.toBeNull();
    expect(await computeEnvironmentId(1, 'wt')).not.toBe(before);
  });

  test('asks once per executable path across project directories', async () => {
    const root = tempDir();
    const tools = fakeTools(['', 'a', 'b', 'c']);
    await environmentProbes.tools(1, root);
    for (const tool of ['node', 'bun', 'pnpm', 'npm', 'git', 'gitleaks']) {
      expect([tool, tools.count(tool)]).toEqual([tool, 1]);
    }
    await environmentProbes.tools(1, root);
    expect(tools.count('pnpm')).toBe(2);
  });

  test('asks again where packageManager differs', async () => {
    const root = tempDir();
    put(root, 'b/package.json', '{"packageManager":"pnpm@8.0.0"}');
    const tools = fakeTools(['', 'a', 'b']);
    tools.versions['pnpm@b'] = '8.0.0';
    const before = await environmentProbes.tools(1, root);
    expect(tools.count('pnpm')).toBe(2);
    tools.versions['pnpm@b'] = '8.0.1';
    expect(await environmentProbes.tools(1, root)).not.toBe(before);
  });

  test('includes the configured runtime node', async () => {
    const dir = join(tempDir(), 'ツール 置き場');
    mkdirSync(dir);
    const windows = process.platform === 'win32';
    const bin = join(dir, windows ? 'node.cmd' : 'node-runtime');
    const install = (version: string) =>
      writeFileSync(
        bin,
        windows ? `@echo off\r\necho ${version}\r\n` : `#!/bin/sh\necho ${version}\n`,
        { mode: 0o755 },
      );
    fakeTools();
    const fake = { ...toolHost };
    // The configured executable is really resolved and started; the rest stay fake.
    toolHost.which = (name) => (name === bin ? realHost.which(name) : fake.which(name));
    toolHost.run = (command, cwd) =>
      command.includes(bin) ? realHost.run(command, cwd) : fake.run(command, cwd);
    toolHost.runDirect = (file, args, cwd) =>
      file === bin ? realHost.runDirect(file, args, cwd) : fake.runDirect(file, args, cwd);
    process.env.RAPITAS_NODE_BIN = bin;
    try {
      await asInProduction(async () => {
        install('v22.1.0');
        const before = await environmentProbes.tools(1, dir);
        expect(before).toContain('v22.1.0');
        install('v22.2.0');
        expect(await environmentProbes.tools(1, dir)).toContain('v22.2.0');
      });
    } finally {
      delete process.env.RAPITAS_NODE_BIN;
    }
  }, 60_000);

  test('a changed executable path changes the id', async () => {
    fakeTools();
    const before = await environmentProbes.tools(1, 'wt');
    toolHost.which = (name) => `/elsewhere/${basename(name)}`;
    expect(await environmentProbes.tools(1, 'wt')).not.toBe(before);
  });

  test('asks yarn only where yarn.lock exists', async () => {
    const root = tempDir();
    put(root, 'y/yarn.lock', '');
    const tools = fakeTools(['', 'x', 'y']);
    await environmentProbes.tools(1, root);
    expect(tools.asked.filter((a) => a.tool === 'yarn').map((a) => basename(a.cwd))).toEqual(['y']);
  });

  test('spawns no duplicate version command on a real worktree', async () => {
    environmentProbes.settings = async () => 'settings-1';
    const elapsed: number[] = [];
    let records: CommandEvidence[] = [];
    const spent: string[] = [];
    for (const name of COMPONENTS) {
      const probe = environmentProbes[name];
      environmentProbes[name] = async (...args) => {
        const from = performance.now();
        const value = await probe(...args);
        spent.push(`${name}=${Math.round(performance.now() - from)}`);
        return value;
      };
    }
    await asInProduction(async () => {
      for (let run = 0; run < 3; run++) {
        records = [];
        const startedAt = performance.now();
        expect(
          await withCommandEvidence(records, () => computeEnvironmentId(1, REPO)),
        ).not.toBeNull();
        elapsed.push(Math.round(performance.now() - startedAt));
      }
    });
    const versions = records.map((r) => r.command).filter((c) => /(--version| version)$/.test(c));
    // This repository pins no tool per project, so one executable is asked once.
    expect(versions.length).toBeGreaterThan(0);
    expect(new Set(versions).size).toBe(versions.length);
    console.log(
      `environment id: ${records.length} spawns, ${versions.length} version commands, ms=${elapsed.join('/')}`,
    );
    console.log(`  per component: ${spent.join(' ')}`);
    for (const record of records) console.log(`  ${record.command}`);
  }, 120_000);

  test('environment variables that steer the checks are included', async () => {
    const before = await environmentProbes.env(1, 'wt');
    process.env.RAPITAS_VERIFY_FIXTURE = '1';
    try {
      expect(await environmentProbes.env(1, 'wt')).not.toBe(before);
    } finally {
      delete process.env.RAPITAS_VERIFY_FIXTURE;
    }
  });

  test('database settings are included and an unreadable task throws', async () => {
    const read = () => environmentProbes.settings(1, 'wt');
    const base = await read();
    taskRow = { forbiddenChangeOverride: true, theme: { runtimeConfigJson: null } };
    const approved = await read();
    taskRow = { forbiddenChangeOverride: false, theme: { runtimeConfigJson: '{"a":1}' } };
    const configured = await read();
    themeRow = { runtimeConfigJson: '{"b":2}' };
    expect(new Set([base, approved, configured, await read()]).size).toBe(4);
    taskRow = null;
    await expect(read()).rejects.toThrow();
  });
});

describe('code identity', () => {
  test('closure includes spawned workers and process-kill scripts', () => {
    const files = verificationCodeIdentity.files.map((f) => f.replace(/\\/g, '/'));
    for (const suffix of [
      'services/agents/verification/automated-verifier.ts',
      'services/agents/verification/runtime-smoke/playwright-worker.mjs',
      'services/agents/verification/test-timing/test-file-timing-preload.ts',
      'scripts/process-kill/verified-kill.cjs',
      'scripts/process-kill/process-table.cjs',
      'services/workflow/verification-job-store.ts',
      'rapitas-backend/bun.lock',
    ]) {
      expect(files.filter((f) => f.endsWith(suffix))).toHaveLength(1);
    }
    expect(files.filter((f) => f.includes('node_modules') || f.includes('.test.'))).toEqual([]);
    expect(verificationCodeIdentity.current()).toMatch(/^[0-9a-f]{64}$/);
  });

  test('code drift yields null', () => {
    const root = tempDir();
    put(root, 'entry.ts', "import { x } from './dep';\nexport const y = x;\n");
    put(root, 'dep.ts', 'export const x = 1;\n');
    const identity = createCodeIdentity([join(root, 'entry.ts')], []);
    expect(identity.current()).toMatch(/^[0-9a-f]{64}$/);
    put(root, 'dep.ts', 'export const x = 2;\n');
    expect(identity.current()).toBeNull();
  });

  test('unreadable source falls back to a per-process id', () => {
    const identity = createCodeIdentity([join(tempDir(), 'absent.ts')], []);
    expect(identity.current()).toStartWith('process:');
    expect(identity.current()).toBe(identity.current());
  });

  test('an unresolvable relative import is a failure, not a shorter closure', () => {
    const root = tempDir();
    put(root, 'entry.ts', "import { x } from './missing';\nexport const y = x;\n");
    expect(createCodeIdentity([join(root, 'entry.ts')], []).current()).toStartWith('process:');
  });
});
