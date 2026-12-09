/**
 * i18n-head-signature
 *
 * Reads the commit HEAD points at straight from the `.git` files (no process): a plain checkout,
 * a linked worktree (`.git` is a file), a branch ref, a packed ref or a detached HEAD.
 * NOT responsible for deciding anything from it — see i18n-integrity-check.ts.
 */
import { readFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';

const OID = /^[0-9a-f]{40,64}$/;

async function readText(path: string): Promise<string | null> {
  try {
    return (await readFile(path, 'utf8')).trim();
  } catch {
    return null;
  }
}

/** Resolve the per-worktree git dir and the common dir (they differ in a linked worktree). */
async function resolveGitDirs(cwd: string): Promise<{ gitDir: string; commonDir: string } | null> {
  const dotGit = join(cwd, '.git');
  const text = await readText(dotGit);
  let gitDir = dotGit;
  if (text !== null && text.startsWith('gitdir:')) {
    const target = text.slice('gitdir:'.length).trim();
    gitDir = isAbsolute(target) ? target : resolve(dirname(dotGit), target);
  } else if (text !== null) {
    return null; // a file that is not a gitdir pointer: unknown layout
  }
  const common = await readText(join(gitDir, 'commondir'));
  const commonDir = common ? (isAbsolute(common) ? common : resolve(gitDir, common)) : gitDir;
  return { gitDir, commonDir };
}

async function resolveRef(commonDir: string, gitDir: string, ref: string): Promise<string | null> {
  for (const base of [gitDir, commonDir]) {
    const loose = await readText(join(base, ref));
    if (loose && OID.test(loose)) return loose;
  }
  const packed = await readText(join(commonDir, 'packed-refs'));
  if (packed === null) return null;
  for (const line of packed.split('\n')) {
    const m = /^([0-9a-f]{40,64}) (\S+)$/.exec(line.trim());
    if (m && m[2] === ref) return m[1];
  }
  return null;
}

/**
 * The commit id HEAD currently points at.
 *
 * @param cwd - Repository (or worktree) root. / リポジトリルート
 * @returns The commit id, or null when it cannot be established. / コミットID。不明なら null
 */
export async function readHeadOid(cwd: string): Promise<string | null> {
  const dirs = await resolveGitDirs(cwd);
  if (!dirs) return null;
  const head = await readText(join(dirs.gitDir, 'HEAD'));
  if (head === null) return null;
  if (OID.test(head)) return head; // detached
  if (!head.startsWith('ref:')) return null;
  return resolveRef(dirs.commonDir, dirs.gitDir, head.slice('ref:'.length).trim());
}
