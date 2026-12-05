/**
 * resolveBaseRef tests
 *
 * Runs against a real temporary git repository (no mock.module) so the merge-base
 * resolution and the diff-structured re-export are both exercised for real.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'child_process';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { resolveBaseRef } from './resolve-base-ref';

// Each case spawns git several times; Windows needs more than the default 5s.
const GIT_TIMEOUT_MS = 30_000;

let dir = '';

const git = (...args: string[]): string =>
  execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();

const commit = (message: string): string => {
  git('commit', '-q', '--allow-empty', '--no-verify', '-m', message);
  return git('rev-parse', 'HEAD');
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'resolve-base-ref-'));
  git('init', '-q', '-b', 'trunk');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'test');
  git('config', 'commit.gpgsign', 'false');
}, GIT_TIMEOUT_MS);

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** develop at the 1st commit, release at the 2nd, then a feature branch with one more. */
const buildBranches = (): { developSha: string; releaseSha: string } => {
  const developSha = commit('first');
  git('branch', 'develop');
  const releaseSha = commit('second');
  git('branch', 'release');
  git('checkout', '-q', '-b', 'feature');
  commit('third');
  return { developSha, releaseSha };
};

describe('resolveBaseRef', () => {
  test(
    'uses the preferred base branch before the develop guess',
    async () => {
      const { releaseSha } = buildBranches();
      expect(await resolveBaseRef(dir, 'release')).toBe(releaseSha);
    },
    GIT_TIMEOUT_MS,
  );

  test(
    'ignores an unsafe ref and falls back to develop',
    async () => {
      const { developSha } = buildBranches();
      expect(await resolveBaseRef(dir, '; rm -rf /')).toBe(developSha);
    },
    GIT_TIMEOUT_MS,
  );

  test(
    'returns null when no base branch exists',
    async () => {
      commit('first');
      expect(await resolveBaseRef(dir)).toBeNull();
    },
    GIT_TIMEOUT_MS,
  );

  test(
    'picks the newer merge-base when origin lags behind the local branch',
    async () => {
      const originSha = commit('first');
      git('update-ref', 'refs/remotes/origin/develop', originSha);
      const localSha = commit('second');
      git('branch', 'develop');
      git('checkout', '-q', '-b', 'feature');
      commit('third');
      expect(await resolveBaseRef(dir)).toBe(localSha);
    },
    GIT_TIMEOUT_MS,
  );

  test(
    'keeps the origin merge-base when origin and local have diverged',
    async () => {
      commit('first');
      git('checkout', '-q', '-b', 'develop');
      commit('local only');
      git('checkout', '-q', '-b', 'remote-side', 'trunk');
      const originSha = commit('origin only');
      git('update-ref', 'refs/remotes/origin/develop', originSha);
      // HEAD contains both sides, so each candidate yields a different merge-base.
      git('merge', '-q', '--no-ff', '--no-verify', '-m', 'merge', 'develop');
      expect(await resolveBaseRef(dir)).toBe(originSha);
    },
    GIT_TIMEOUT_MS,
  );

  test('is the same function diff-structured re-exports', async () => {
    const diffStructured = await import('../diff-structured');
    expect(diffStructured.resolveBaseRef).toBe(resolveBaseRef);
  });
});
