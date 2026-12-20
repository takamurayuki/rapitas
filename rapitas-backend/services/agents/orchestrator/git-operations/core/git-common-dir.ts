/**
 * GitOperations — Common Dir
 *
 * Resolves the shared `.git` directory that a repository and all its linked
 * worktrees have in common. Not responsible for deciding what two equal or
 * different answers mean for a caller.
 */
import { resolve } from 'path';
import { execGitReadonly } from './git-exec';

/**
 * Resolve the absolute, normalized git-common-dir for a directory.
 *
 * @param workingDirectory - Directory inside a git repo. / git リポジトリ内のディレクトリ
 * @returns Normalized common dir, or null on failure. / 正規化済み common dir、失敗時 null
 */
export async function gitCommonDir(workingDirectory: string): Promise<string | null> {
  try {
    const normalize = (p: string) => p.trim().replace(/\\/g, '/').replace(/\/+$/, '');
    const commonDir = await execGitReadonly('git rev-parse --git-common-dir', {
      cwd: workingDirectory,
    });
    let common = normalize(commonDir.stdout);
    if (!/^([a-zA-Z]:)?\//.test(common)) {
      // A relative answer is relative to the CWD git ran in, not the toplevel:
      // from a subdirectory of the primary checkout git says `../.git`, and
      // gluing that onto the toplevel produced `<root>/../.git`, which never
      // equalled the primary's `<root>/.git` (isBackendPrimaryCheckout was
      // false for the backend's own checkout, 2026-09-07). path.resolve
      // collapses the `..` and yields the same absolute path from either side.
      common = normalize(resolve(workingDirectory, common));
    }
    return common;
  } catch {
    return null;
  }
}
