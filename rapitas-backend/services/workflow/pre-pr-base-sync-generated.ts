/**
 * PrePrBaseSyncGenerated
 *
 * Settles base-sync merge conflicts in generated files by regenerating them
 * from their cleanly merged sources, so the bounded aux resolver never receives
 * them. The generated messages JSON alone is ~600k characters, which pushed
 * every conflict containing it past the aux prompt limit and withheld the PR
 * (task 1654 blocked three times on 2026-12-05).
 * Not responsible for hand-written conflicts — those stay with the aux resolver.
 */
import { createLogger } from '../../config/logger';

const log = createLogger('workflow:pre-pr-base-sync-generated');

/** Generated message catalogs, rebuilt from `messages/fragments` by the generator. */
export const GENERATED_MESSAGE_FILES = [
  'rapitas-frontend/messages/ja.json',
  'rapitas-frontend/messages/en.json',
];
const FRAGMENT_PREFIX = 'rapitas-frontend/messages/fragments/';
const GENERATOR = 'rapitas-frontend/scripts/generate-messages.mjs';

/** Runs `node <args>` in a cwd; throws on a non-zero exit. */
export type RunNode = (args: string[], cwd: string) => Promise<void>;

type RunGit = (args: string[], cwd: string, opts?: { skipLog?: boolean }) => Promise<string>;

const normalize = (file: string): string => file.replace(/\\/g, '/');

async function runNodeScript(args: string[], cwd: string): Promise<void> {
  const proc = Bun.spawn(['node', ...args], { cwd, stdout: 'ignore', stderr: 'pipe' });
  const code = await proc.exited;
  if (code !== 0) {
    const stderr = await new Response(proc.stderr).text();
    throw new Error(`node ${args.join(' ')} exited ${code}: ${stderr.slice(0, 500)}`);
  }
}

/**
 * Regenerate conflicted generated files and stage them. When nothing else is in
 * conflict, the merge is concluded here as well. Any failure leaves the
 * conflict list untouched so the caller's normal path decides.
 *
 * @param p - Worktree cwd, conflicted files, git runner and optional node runner / 対象と実行手段
 * @returns Conflicts that still need resolving; empty means the merge is committed / 残りの競合
 */
export async function settleGeneratedConflicts(p: {
  gitCwd: string;
  conflicts: string[];
  runGit: RunGit;
  runNode?: RunNode;
}): Promise<string[]> {
  const isGenerated = (f: string) => GENERATED_MESSAGE_FILES.includes(normalize(f));
  if (!p.conflicts.some(isGenerated)) return p.conflicts;
  // A fragment still holding conflict markers is not valid JSON; regenerating
  // from it would fail or bake the markers in.
  if (p.conflicts.some((f) => normalize(f).startsWith(FRAGMENT_PREFIX))) return p.conflicts;

  const remaining = p.conflicts.filter((f) => !isGenerated(f));
  try {
    await (p.runNode ?? runNodeScript)([GENERATOR], p.gitCwd);
    await p.runGit(['add', '--', ...GENERATED_MESSAGE_FILES], p.gitCwd);
    if (remaining.length === 0) {
      // core.editor=true keeps `merge --continue` from opening an editor.
      await p.runGit(['-c', 'core.editor=true', 'merge', '--continue'], p.gitCwd, {
        skipLog: true,
      });
    }
  } catch (err) {
    log.warn({ err, gitCwd: p.gitCwd }, '[base-sync] regenerating generated files failed');
    return p.conflicts;
  }
  log.info(
    { gitCwd: p.gitCwd, remaining: remaining.length },
    '[base-sync] regenerated conflicted generated files',
  );
  return remaining;
}
