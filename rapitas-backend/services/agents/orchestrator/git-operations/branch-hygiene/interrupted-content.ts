/**
 * InterruptedContent
 *
 * Tells whether the files an interrupted `git worktree add` left on disk are only
 * the part of the commit it had written so far. Reads the worktree through a
 * temporary index and changes nothing in it. Not responsible for deciding that the
 * add was interrupted (stale-init-lock.ts) or for removing anything.
 */
import { execFile } from 'node:child_process';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/**
 * Compare the directory with its HEAD commit.
 *
 * The add dies before it writes the index, so plain `git status` calls every file
 * it did check out untracked. Against an index made from HEAD, a missing file is
 * one it had not reached, and an empty one is the file it was writing. Any other
 * difference is content someone made.
 *
 * @param dir - Worktree path / 作業場所のパス
 * @returns True only when nothing there goes beyond HEAD; false when unreadable / HEAD に無い内容が無ければ true
 */
export async function holdsOnlyCheckedOutFiles(dir: string): Promise<boolean> {
  let scratch: string | null = null;
  try {
    scratch = await mkdtemp(join(tmpdir(), 'rapitas-index-'));
    const options = {
      cwd: dir,
      env: { ...process.env, GIT_INDEX_FILE: join(scratch, 'index') },
      encoding: 'utf8' as const,
      maxBuffer: 32 * 1024 * 1024,
      timeout: 120_000,
      windowsHide: true,
    };
    await execFileAsync('git', ['read-tree', 'HEAD'], options);
    const { stdout } = await execFileAsync(
      'git',
      ['status', '--porcelain', '-z', '--no-renames', '--untracked-files=normal'],
      options,
    );
    for (const line of stdout.split('\0')) {
      if (line === '' || line.startsWith(' D ')) continue;
      if (!line.startsWith(' M ')) return false;
      if ((await stat(join(dir, line.slice(3)))).size !== 0) return false;
    }
    return true;
  } catch {
    return false;
  } finally {
    if (scratch) await rm(scratch, { recursive: true, force: true }).catch(() => {});
  }
}
