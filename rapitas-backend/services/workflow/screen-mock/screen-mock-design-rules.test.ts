/**
 * screen-mock-design-rules.test
 *
 * The boundaries of picking the design rules for a mock (#2060), with real git
 * repositories in temporary directories.
 */
import { describe, it, expect, mock, beforeEach, afterAll } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

type TaskRow = {
  workingDirectory?: string | null;
  theme?: { workingDirectory?: string | null; defaultBranch?: string | null } | null;
};
let row: TaskRow | null = {};
let readError: Error | null = null;
mock.module('../../../config', () => ({
  prisma: {
    task: {
      findUnique: async () => {
        if (readError) throw readError;
        return row;
      },
    },
  },
}));
mock.module('../../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));

const { isRapitasRepository, readMockDesignRules } = await import('./screen-mock-design-rules');

// Each case spawns several real git processes; Windows exceeds Bun's 5 s default under load.
const GIT_TEST_TIMEOUT_MS = 30_000;
const RAPITAS_RULE = 'AI-generated look';
const made: string[] = [];
const tempDir = () => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'mock-rules-')));
  made.push(dir);
  return dir;
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
    cwd,
    stdio: 'pipe',
  });
const writeVisual = (dir: string, content: string) => {
  mkdirSync(join(dir, 'docs', 'design'), { recursive: true });
  writeFileSync(join(dir, 'docs', 'design', 'visual.md'), content);
};
const project = (visual: string) => {
  const dir = tempDir();
  writeVisual(dir, visual);
  return dir;
};
const repository = () => {
  const dir = tempDir();
  git(dir, 'init', '-b', 'main');
  git(dir, 'commit', '--allow-empty', '-m', 'first');
  return dir;
};
const designDoc = async () => {
  const rules = await readMockDesignRules(2060);
  if (!rules.ok) throw new Error('rules unreadable');
  return rules.designDoc;
};

beforeEach(() => {
  row = {};
  readError = null;
});
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

describe('readMockDesignRules', () => {
  it('uses the rapitas rules when no working directory is set', async () => {
    for (const value of [null, '', '   ']) {
      row = { workingDirectory: value, theme: { workingDirectory: value } };
      expect(await designDoc()).toContain(RAPITAS_RULE);
    }
    row = { theme: null };
    expect(await designDoc()).toContain(RAPITAS_RULE);
  });

  it('treats a blank visual.md as absent', async () => {
    row = { workingDirectory: project(' \n\t\n') };
    expect(await designDoc()).toBeNull();
  });

  it('prefers the task working directory over the theme one', async () => {
    row = {
      workingDirectory: project('FROM-TASK'),
      theme: { workingDirectory: project('FROM-THEME') },
    };
    expect(await designDoc()).toBe('FROM-TASK');
    row = { workingDirectory: ' ', theme: { workingDirectory: project('FROM-THEME') } };
    expect(await designDoc()).toBe('FROM-THEME');
  });

  it('cuts visual.md at 12000 characters', async () => {
    row = { workingDirectory: project(`${'a'.repeat(12_000)}b`) };
    expect(await designDoc()).toBe('a'.repeat(12_000));
  });

  it(
    'reads visual.md from the base branch first',
    async () => {
      const origin = repository();
      writeVisual(origin, 'FROM-BASE');
      git(origin, 'add', '-A');
      git(origin, 'commit', '-m', 'visual');
      const clone = join(tempDir(), 'clone');
      git(origin, 'clone', origin, clone);
      writeVisual(clone, 'STALE-TREE');
      row = { theme: { workingDirectory: clone, defaultBranch: 'main' } };
      expect(await designDoc()).toBe('FROM-BASE');
    },
    GIT_TEST_TIMEOUT_MS,
  );

  it('does not fall back to the rapitas rules when the task cannot be read', async () => {
    readError = new Error('db down');
    await expect(readMockDesignRules(2060)).rejects.toThrow('db down');
    readError = null;
    row = null;
    await expect(readMockDesignRules(2060)).rejects.toThrow('not found');
  });
});

describe('isRapitasRepository', () => {
  it.skipIf(process.platform !== 'win32')(
    'treats a differently cased path as rapitas',
    async () => {
      const root = repository();
      expect(await isRapitasRepository(root.toUpperCase(), root)).toBe(true);
    },
    GIT_TEST_TIMEOUT_MS,
  );

  it(
    'treats a linked worktree and a subdirectory as the same repository',
    async () => {
      const root = repository();
      const linked = join(tempDir(), 'linked');
      git(root, 'worktree', 'add', linked, '-b', 'other');
      mkdirSync(join(root, 'sub'));
      expect(await isRapitasRepository(linked, root)).toBe(true);
      expect(await isRapitasRepository(join(root, 'sub'), root)).toBe(true);
      expect(await isRapitasRepository(repository(), root)).toBe(false);
    },
    GIT_TEST_TIMEOUT_MS,
  );

  it('keeps a non-git path under the rapitas root', async () => {
    const root = tempDir();
    mkdirSync(join(root, '..sub'));
    expect(await isRapitasRepository(root, root)).toBe(true);
    expect(await isRapitasRepository(join(root, '..sub'), root)).toBe(true);
    expect(await isRapitasRepository(join(root, 'missing', 'deeper'), root)).toBe(true);
  });

  it('treats a missing outside directory as a generated project', async () => {
    const root = tempDir();
    const missing = join(tempDir(), 'missing');
    expect(await isRapitasRepository(missing, root)).toBe(false);
    expect(await isRapitasRepository(tempDir(), root)).toBe(false);
    row = { workingDirectory: missing };
    expect(await designDoc()).toBeNull();
  });
});
