/**
 * rework-test-helpers
 *
 * Builds throwaway git repositories with fixed commit dates for the rework
 * report tests. Test-only; never imported by production code.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

export const DAY = 86400;

/** Epoch seconds of a UTC date, e.g. `epoch('2026-12-01T12:00:00Z')`. */
export function epoch(iso: string): number {
  return Math.floor(new Date(iso).getTime() / 1000);
}

export class TempRepo {
  readonly dir: string;

  constructor() {
    this.dir = mkdtempSync(join(tmpdir(), 'rework-test-'));
    this.git(['init', '-q', '-b', 'main']);
    this.git(['config', 'user.email', 'test@example.com']);
    this.git(['config', 'user.name', 'Test']);
    this.git(['config', 'commit.gpgsign', 'false']);
    this.git(['config', 'core.autocrlf', 'false']);
  }

  /** Runs git with both author and committer dates pinned to `at`. */
  git(args: string[], at?: number): string {
    const env = { ...process.env };
    if (at !== undefined) {
      env.GIT_AUTHOR_DATE = `${at} +0000`;
      env.GIT_COMMITTER_DATE = `${at} +0000`;
    }
    return execFileSync('git', args, { cwd: this.dir, env, encoding: 'utf8' }).trim();
  }

  /** Writes (string) or deletes (null) files, commits them at `at`, returns the hash. */
  commit(message: string, files: Record<string, string | null>, at: number): string {
    for (const [path, content] of Object.entries(files)) {
      const full = join(this.dir, path);
      if (content === null) {
        unlinkSync(full);
      } else {
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, content);
      }
    }
    this.git(['add', '-A']);
    this.git(['commit', '-q', '-m', message], at);
    return this.head();
  }

  head(): string {
    return this.git(['rev-parse', 'HEAD']);
  }

  /**
   * Creates `branch` from main, commits `files` on it (one commit per entry of
   * `commits`), returns to main and merges with a PR-style heading at `mergeAt`.
   * Returns the hashes of the branch commits and of the merge.
   */
  taskMerge(
    branch: string,
    pr: number,
    commits: Array<{ message: string; files: Record<string, string | null>; at: number }>,
    mergeAt: number,
    heading?: string,
  ): { commits: string[]; merge: string } {
    this.git(['checkout', '-q', '-b', branch, 'main']);
    const hashes = commits.map((c) => this.commit(c.message, c.files, c.at));
    this.git(['checkout', '-q', 'main']);
    const subject = heading ?? `Merge pull request #${pr} from owner/${branch}`;
    this.git(['merge', '--no-ff', '-q', '-m', subject, branch], mergeAt);
    return { commits: hashes, merge: this.head() };
  }

  /**
   * Merges `branch` into the current branch without committing, tolerating a
   * conflict, then writes `resolved` over the files and commits with `heading`.
   * The merge commit itself therefore authors any line that differs from both sides.
   */
  mergeResolved(
    branch: string,
    heading: string,
    resolved: Record<string, string>,
    at: number,
  ): string {
    try {
      this.git(['merge', '--no-ff', '--no-commit', '-q', branch], at);
    } catch {
      // A conflicting merge exits non-zero and leaves the merge in progress, which is the point.
    }
    for (const [path, content] of Object.entries(resolved)) {
      writeFileSync(join(this.dir, path), content);
    }
    this.git(['add', '-A']);
    this.git(['commit', '-q', '-m', heading], at);
    return this.head();
  }

  /** `git revert --no-edit` on main; pass mainline 1 to revert a merge commit. */
  revert(hash: string, at: number, mainline?: number): string {
    const args = ['revert', '--no-edit'];
    if (mainline) args.push('-m', String(mainline));
    this.git([...args, hash], at);
    return this.head();
  }

  cleanup(): void {
    rmSync(this.dir, { recursive: true, force: true });
  }
}

/**
 * Builds a file body of `n` lines `l1..ln`, with 1-based `overrides` replacing single lines.
 * Distinct line text keeps `git blame` from merging unrelated lines.
 */
export function lines(n: number, overrides: Record<number, string> = {}, eol = '\n'): string {
  return Array.from({ length: n }, (_, i) => overrides[i + 1] ?? `l${i + 1}`).join(eol) + eol;
}
