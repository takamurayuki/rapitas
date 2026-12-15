/**
 * i18n-head-signature.test
 *
 * HEAD's commit id is read from the .git files for every layout the repo uses: a branch ref,
 * a packed ref, a detached HEAD and a linked worktree whose `.git` is a file.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readHeadOid } from './i18n-head-signature';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const roots: string[] = [];

function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'head-sig-'));
  roots.push(d);
  return d;
}

afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

describe('readHeadOid', () => {
  test('a branch ref (no reflog needed): follows a new commit on the same branch', async () => {
    const d = tmp();
    mkdirSync(join(d, '.git/refs/heads'), { recursive: true });
    writeFileSync(join(d, '.git/HEAD'), 'ref: refs/heads/main\n');
    writeFileSync(join(d, '.git/refs/heads/main'), `${A}\n`);
    expect(await readHeadOid(d)).toBe(A);
    writeFileSync(join(d, '.git/refs/heads/main'), `${B}\n`);
    expect(await readHeadOid(d)).toBe(B);
  });

  test('a packed ref is read when the loose ref is gone', async () => {
    const d = tmp();
    mkdirSync(join(d, '.git'), { recursive: true });
    writeFileSync(join(d, '.git/HEAD'), 'ref: refs/heads/main\n');
    writeFileSync(join(d, '.git/packed-refs'), `# pack-refs\n${A} refs/heads/main\n`);
    expect(await readHeadOid(d)).toBe(A);
  });

  test('a detached HEAD is its own commit id', async () => {
    const d = tmp();
    mkdirSync(join(d, '.git'), { recursive: true });
    writeFileSync(join(d, '.git/HEAD'), `${B}\n`);
    expect(await readHeadOid(d)).toBe(B);
  });

  test('a linked worktree: .git is a file, branch refs live in the common dir', async () => {
    const main = tmp();
    const wt = tmp();
    mkdirSync(join(main, '.git/refs/heads'), { recursive: true });
    mkdirSync(join(main, '.git/worktrees/w1'), { recursive: true });
    writeFileSync(join(main, '.git/refs/heads/feat'), `${A}\n`);
    writeFileSync(join(main, '.git/worktrees/w1/HEAD'), 'ref: refs/heads/feat\n');
    writeFileSync(join(main, '.git/worktrees/w1/commondir'), '../..\n');
    writeFileSync(join(wt, '.git'), `gitdir: ${join(main, '.git/worktrees/w1')}\n`);
    expect(await readHeadOid(wt)).toBe(A);
  });

  test('anything unreadable is null, so the caller never skips', async () => {
    expect(await readHeadOid(join(tmpdir(), 'no-such-repo-dir'))).toBeNull();
    const d = tmp();
    mkdirSync(join(d, '.git'), { recursive: true });
    writeFileSync(join(d, '.git/HEAD'), 'ref: refs/heads/unborn\n');
    expect(await readHeadOid(d)).toBeNull();
  });
});
