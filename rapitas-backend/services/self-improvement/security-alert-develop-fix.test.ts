/**
 * security-alert-develop-fix.test
 *
 * The "already fixed on origin/develop" check: lockfile reading boundaries, and
 * its effect through the job entrance, including the real git reader wiring.
 */
import { describe, it, expect, mock } from 'bun:test';
import * as childProcess from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { SecurityAlertJobDeps } from './security-alert-task-job';
import type { CreateTaskInput } from '../task/task-mutation.types';

// NOTE: Only the default-deps test below reaches these fakes; every other test injects its own deps.
const execCalls: { file: string; args: string[]; options?: unknown }[] = [];
const defaultCreated: CreateTaskInput[] = [];
let ghDependabot = '[]';
let gitLockfile = '';

const fakeExecFile = Object.assign(() => {}, {
  [promisify.custom]: async (file: string, args: string[], options?: unknown) => {
    execCalls.push({ file, args, options });
    if (file === 'git') return { stdout: gitLockfile, stderr: '' };
    if (args[0] === 'repo') return { stdout: 'owner/repo\n', stderr: '' };
    const dependabot = args.some((a) => a.includes('/dependabot/'));
    return { stdout: dependabot ? ghDependabot : '[]', stderr: '' };
  },
});
const realChildProcess = { ...childProcess };
mock.module('node:child_process', () => ({ ...realChildProcess, execFile: fakeExecFile }));
mock.module('../../config/database', () => ({
  prisma: { task: { findMany: async () => [] } },
  ensureDatabaseConnection: async () => {},
}));
const realMutations = { ...(await import('../task/task-mutations')) };
mock.module('../task/task-mutations', () => ({
  ...realMutations,
  createTask: async (_prisma: unknown, input: CreateTaskInput) => {
    defaultCreated.push(input);
    return { id: 1 };
  },
}));
const realThemes = { ...(await import('./repo-theme-selection')) };
mock.module('./repo-theme-selection', () => ({
  ...realThemes,
  listAutoRunThemes: async () => [{ id: 7, workingDirectory: '/w' }],
}));

const { runSecurityAlertTaskJob, runSecurityAlertTaskJobHandler } =
  await import('./security-alert-task-job');
const { isFixedInLockfile, createReadDevelopFile } = await import('./security-alert-develop-fix');

const NOW = new Date('2026-12-20T00:00:00.000Z');
const PNPM = 'rapitas-frontend/pnpm-lock.yaml';

const depAlert = (number = 271, fix: string | null = '7.3.8', name = 'vite', path = PNPM) => ({
  number,
  created_at: NOW.toISOString(),
  dependency: { package: { name }, manifest_path: path },
  security_advisory: { severity: 'critical' },
  security_vulnerability: fix ? { first_patched_version: { identifier: fix } } : {},
});

const pnpmLock = (...keys: string[]) =>
  [
    "lockfileVersion: '9.0'",
    '',
    'packages:',
    '',
    ...keys.map((k) => `  ${k}:\n    resolution: {}\n`),
  ].join('\n');

function setup(
  dependabot: unknown[],
  readDevelopFile: SecurityAlertJobDeps['readDevelopFile'],
  over: Partial<SecurityAlertJobDeps> = {},
) {
  const created: CreateTaskInput[] = [];
  const reads: string[] = [];
  const deps: SecurityAlertJobDeps = {
    now: () => NOW,
    resolveRepo: async () => 'owner/repo',
    listEnabledThemes: async () => [{ id: 7, workingDirectory: '/w' }],
    fetchAlerts: async (_repo, source) => (source === 'dependabot' ? dependabot : []),
    listSecurityTasks: async () => [],
    createTask: async (input) => {
      created.push(input);
      return { id: created.length };
    },
    readDevelopFile: async (path) => {
      reads.push(path);
      return readDevelopFile(path);
    },
    ...over,
  };
  return { deps, created, reads };
}

const KEY = `dependabot:vite@${PNPM}`;

describe('job entrance with origin/develop', () => {
  it('scene 8: skips an alert already fixed on develop', async () => {
    const { deps, created, reads } = setup([depAlert()], async () =>
      pnpmLock('vite@7.3.8', 'vite@7.4.0'),
    );
    const result = await runSecurityAlertTaskJob(deps);
    expect(created).toEqual([]);
    expect(reads).toEqual([PNPM]);
    expect(result).toMatchObject({
      filed: 0,
      skipped: [{ key: KEY, reason: 'fixed_on_develop' }],
      failure: null,
    });
  });

  it('scene 9: files when one 7.3.7 remains on develop', async () => {
    const { deps, created } = setup([depAlert()], async () => pnpmLock('vite@7.3.8', 'vite@7.3.7'));
    expect((await runSecurityAlertTaskJob(deps)).filed).toBe(1);
    expect(created).toHaveLength(1);
  });

  it('the job files an alert whose old version is double-quoted', async () => {
    const { deps, created } = setup([depAlert()], async () =>
      pnpmLock('vite@7.3.8', '"vite@7.3.7"'),
    );
    const result = await runSecurityAlertTaskJob(deps);
    expect(result).toMatchObject({ filed: 1, skipped: [], failure: null });
    expect(created).toHaveLength(1);
  });

  it('the job files an alert when the develop lockfile cannot be parsed', async () => {
    const { deps, created } = setup(
      [depAlert()],
      async () => `${pnpmLock('vite@7.3.8')}\n<<<<<<< HEAD\n=======\n>>>>>>> other\n`,
    );
    const result = await runSecurityAlertTaskJob(deps);
    expect(result).toMatchObject({ filed: 1, skipped: [], failure: null });
    expect(created).toHaveLength(1);
  });

  it('scene 10: files when the develop lockfile cannot be read', async () => {
    const { deps, created } = setup([depAlert()], async () => {
      throw new Error("fatal: invalid object name 'origin/develop'");
    });
    const result = await runSecurityAlertTaskJob(deps);
    expect(result).toMatchObject({ filed: 1, skipped: [], failure: null });
    expect(created).toHaveLength(1);
  });

  it('an alert without a fix version is not checked', async () => {
    const { deps, reads } = setup([depAlert(271, null)], async () => pnpmLock('vite@7.3.8'));
    expect((await runSecurityAlertTaskJob(deps)).filed).toBe(1);
    expect(reads).toEqual([]);
  });

  it('unsupported manifests are not read', async () => {
    const alerts = [
      depAlert(1, '1.0.0', 'a', 'src-tauri/Cargo.lock'),
      depAlert(2, '1.0.0', 'b', 'package.json'),
    ];
    const { deps, reads } = setup(alerts, async () => pnpmLock('a@9.0.0', 'b@9.0.0'));
    expect((await runSecurityAlertTaskJob(deps)).filed).toBe(2);
    expect(reads).toEqual([]);
  });

  it('keeps only unfixed alerts of a mixed key', async () => {
    const { deps, created, reads } = setup(
      [depAlert(1, '7.3.8'), depAlert(2, '7.3.10')],
      async () => pnpmLock('vite@7.3.9'),
    );
    const result = await runSecurityAlertTaskJob(deps);
    expect(result.skipped).toEqual([]);
    expect(created[0].description).toContain('警告番号: 2\n');
    expect(created[0].description).toContain('直る版: 7.3.10\n');
    expect(reads).toEqual([PNPM]);
  });

  it('keeps fixed skips when no theme is enabled', async () => {
    const { deps } = setup(
      [depAlert(), depAlert(2, '9.0.0', 'other')],
      async () => pnpmLock('vite@7.3.8', 'other@1.0.0'),
      { listEnabledThemes: async () => [] },
    );
    const result = await runSecurityAlertTaskJob(deps);
    expect(result.skipped).toEqual([
      { key: KEY, reason: 'fixed_on_develop' },
      { key: '*', reason: 'no_enabled_theme' },
    ]);
  });

  it('default deps read origin/develop through git', async () => {
    // Called with no argument, so the job builds defaultDeps() and reads the lockfile through
    // readDevelopFileFromGit; only the child process and the DB underneath are faked.
    ghDependabot = JSON.stringify([depAlert()]);
    gitLockfile = pnpmLock('vite@7.3.8');
    expect(await runSecurityAlertTaskJobHandler()).toBe(0);
    expect(execCalls.filter((c) => c.file === 'git')).toEqual([
      {
        file: 'git',
        args: ['show', `origin/develop:${PNPM}`],
        // No cwd: git reads the same checkout that gh resolves the alerts' repository from.
        options: { timeout: 30_000, maxBuffer: 64 * 1024 * 1024, windowsHide: true },
      },
    ]);
    expect(defaultCreated).toEqual([]);
    gitLockfile = pnpmLock('vite@7.3.7');
    expect(await runSecurityAlertTaskJobHandler()).toBe(1);
    expect(defaultCreated).toHaveLength(1);
  });
});

describe('isFixedInLockfile', () => {
  const fixed = (text: string, name = 'vite', version = '7.3.8', path = PNPM) =>
    isFixedInLockfile(path, text, name, version);

  it('the exact fix version counts as fixed', () => {
    expect(fixed(pnpmLock('vite@7.3.8'))).toBe(true);
  });

  it('compares versions numerically', () => {
    expect(fixed(pnpmLock('vite@7.3.10'))).toBe(true);
    expect(fixed(pnpmLock('vite@10.0.0'))).toBe(true);
    expect(fixed(pnpmLock('vite@7.3.8'), 'vite', '7.3.10')).toBe(false);
  });

  it('zero entries for the package is unverified', () => {
    expect(fixed('')).toBe(false);
    expect(fixed(pnpmLock('lodash@9.0.0'))).toBe(false);
  });

  it('matches the exact package name only', () => {
    const text = pnpmLock("'@x/vite@1.0.0'", 'evite@1.0.0', 'vite@7.3.8');
    expect(fixed(text)).toBe(true);
    expect(fixed(pnpmLock("'@x/vite@9.0.0'"))).toBe(false);
    expect(fixed(pnpmLock("'@x/vite@9.0.0'"), '@x/vite')).toBe(true);
  });

  it('a non-semver entry makes the lockfile unverified', () => {
    for (const spec of ['file:../vite', 'https://example.com/v.tgz', 'git+ssh://x/y#abc']) {
      expect(fixed(pnpmLock('vite@7.3.8', `vite@${spec}`))).toBe(false);
    }
  });

  it('a prerelease of the fix version is not fixed', () => {
    expect(fixed(pnpmLock('vite@7.3.8-beta.1'))).toBe(false);
    expect(fixed(pnpmLock('vite@7.4.0-beta.1'))).toBe(true);
    expect(fixed(pnpmLock('vite@7.3.8'), 'vite', '7.3.8-beta.1')).toBe(false);
  });

  it('reads pnpm packages and snapshots only', () => {
    const text = [
      "lockfileVersion: '9.0'",
      'overrides:',
      "  'vite@<=7.0.0': ^7.3.8",
      '',
      'packages:',
      '',
      '  vite@7.3.8:',
      '    resolution: {}',
      '',
      'snapshots:',
      '',
      '  vite@7.3.8(@types/node@20.19.39):',
      '    dependencies: {}',
      '  vite@7.3.9: {}',
    ].join('\n');
    expect(fixed(text)).toBe(true);
    expect(fixed(`${text}\n  vite@7.3.7: {}`)).toBe(false);
    expect(fixed(`${text}\n  vite@7.3.7(peer@1.0.0):`)).toBe(false);
  });

  it('reads nested bun.lock entries', () => {
    const bun = (nested: string) =>
      [
        '{',
        '  "lockfileVersion": 1,',
        '  "packages": {',
        '    "vite": ["vite@7.3.8", "", { "peerDependencies": { "x": "1" } }, "sha"],',
        `    "vitest/vite": ["vite@${nested}", "", {}, "sha"],`,
        '  }',
        '}',
      ].join('\n');
    expect(fixed(bun('7.3.9'), 'vite', '7.3.8', 'rapitas-backend/bun.lock')).toBe(true);
    expect(fixed(bun('7.3.7'), 'vite', '7.3.8', 'rapitas-backend/bun.lock')).toBe(false);
  });

  const BUN = 'rapitas-backend/bun.lock';
  const bunLock = (...entries: string[]) =>
    `{\n  "lockfileVersion": 1,\n  "packages": {\n${entries
      .map((e, i) => `    "k${i}": ${e},\n`)
      .join('')}  },\n}\n`;
  const fixedBun = (text: string) => fixed(text, 'vite', '7.3.8', BUN);
  const NEW_BUN = '["vite@7.3.8", "", {}, "sha"]';

  it('counts double-quoted keys in packages', () => {
    expect(fixed(pnpmLock('vite@7.3.8', '"vite@7.3.7"'))).toBe(false);
  });

  it('counts double-quoted keys in snapshots', () => {
    const text = `${pnpmLock('vite@7.3.8')}\nsnapshots:\n\n  "vite@7.3.7": {}\n`;
    expect(fixed(text)).toBe(false);
  });

  it('counts double-quoted scoped keys', () => {
    const text = pnpmLock("'@x/vite@7.3.8'", '"@x/vite@7.3.7"');
    expect(fixed(text, '@x/vite')).toBe(false);
  });

  it('counts bun entries with a space before the spec', () => {
    expect(fixedBun(bunLock(NEW_BUN, '[ "vite@7.3.7", "", {}, "sha"]'))).toBe(false);
  });

  it('counts bun entries with a newline before the spec', () => {
    expect(fixedBun(bunLock(NEW_BUN, '[\n      "vite@7.3.7", "", {}, "sha"]'))).toBe(false);
  });

  it('counts old versions regardless of yaml layout', () => {
    const head = "lockfileVersion: '9.0'";
    const newer = 'snapshots:\n  vite@7.3.8: {}';
    const layouts = [
      'packages:\n    vite@7.3.7: {}',
      'packages: {vite@7.3.7: {}}',
      'packages: # installed\n  vite@7.3.7: {}',
    ];
    for (const old of layouts) {
      expect(fixed([head, old, newer].join('\n'))).toBe(false);
    }
  });

  it('reads every pnpm document', () => {
    const second = `---\n${pnpmLock('"vite@7.3.7"')}`;
    expect(fixed(`${pnpmLock('vite@7.3.8')}\n${second}`)).toBe(false);
    expect(fixed(`${pnpmLock('vite@7.3.8')}\n---\n${pnpmLock('vite@7.4.0')}`)).toBe(true);
  });

  it('an unparsable lockfile is unverified', () => {
    const marker = '<<<<<<< HEAD\n=======\n>>>>>>> other\n';
    expect(fixed(`${pnpmLock('vite@7.3.8')}\n${marker}`)).toBe(false);
    expect(fixedBun(`${bunLock(NEW_BUN)}${marker}`)).toBe(false);
  });

  it('an unexpected lockfile shape is unverified', () => {
    const pnpm = pnpmLock('vite@7.3.8');
    expect(fixed(pnpm.replace("'9.0'", "'6.0'"))).toBe(false);
    expect(fixed("lockfileVersion: '9.0'\npackages:\n  - vite@7.3.8\n")).toBe(false);
    expect(fixed(`${pnpm}\nsnapshots: broken\n`)).toBe(false);
    expect(fixedBun(bunLock(NEW_BUN).replace(': 1,', ': 2,'))).toBe(false);
    expect(fixedBun(bunLock(NEW_BUN, '{ "version": "7.3.7" }'))).toBe(false);
    expect(fixedBun(bunLock(NEW_BUN, '[7, "vite@7.3.7"]'))).toBe(false);
  });

  it('parses the repository lockfiles', () => {
    const root = join(import.meta.dir, '../../..');
    for (const [path, name] of [
      ['rapitas-frontend/pnpm-lock.yaml', 'vite'],
      [BUN, 'elysia'],
    ]) {
      const text = readFileSync(join(root, path), 'utf8');
      expect(fixed(text, name, '0.0.1', path)).toBe(true);
      expect(fixed(text, name, '999.0.0', path)).toBe(false);
    }
  });

  it('handles CRLF lockfiles', () => {
    expect(fixed(pnpmLock('vite@7.3.8').replace(/\n/g, '\r\n'))).toBe(true);
    expect(fixed(pnpmLock('vite@7.3.7').replace(/\n/g, '\r\n'))).toBe(false);
  });
});

describe('createReadDevelopFile', () => {
  it('reads the manifest from origin/develop', async () => {
    const calls: string[][] = [];
    const read = createReadDevelopFile(async (args) => {
      calls.push(args);
      return 'text';
    });
    expect(await read(PNPM)).toBe('text');
    expect(calls).toEqual([['show', `origin/develop:${PNPM}`]]);
  });
});
