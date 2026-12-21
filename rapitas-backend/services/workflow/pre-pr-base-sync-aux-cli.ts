/**
 * PrePrBaseSyncAuxCli
 *
 * Default conflict resolver for the pre-PR base sync: one bounded aux-AI call
 * that rewrites every conflicted file and concludes the merge.
 * Not responsible for fetching, merging or re-verifying — see pre-pr-base-sync.ts.
 */
import { createLogger } from '../../config/logger';

const log = createLogger('workflow:pre-pr-base-sync');

// Bounded prompt size for the aux-CLI conflict resolution. Beyond this the
// one-shot text model cannot reliably reproduce full files — fail over to the
// unresolved path (conflict task / manual) instead of risking a mangled merge.
const MAX_CONFLICT_PROMPT_CHARS = 160_000;

// Upper bound, in UTF-8 bytes (not UTF-16 units), on one resolved file written back from the AI reply (CodeQL js/http-to-file-access).
const MAX_RESOLVED_FILE_BYTES = 1024 * 1024;

/** Delimiters the aux CLI must echo around each resolved file. */
const FILE_BLOCK_RE = /<<<RAPITAS_FILE:\s*(.+?)\s*>>>\r?\n([\s\S]*?)<<<RAPITAS_FILE_END>>>/g;

/**
 * Default conflict resolver: one bounded aux-AI call (subscription CLI via
 * sendAIMessage — never a raw paid-API hit) that receives every conflicted
 * file's markered content plus the task title, and must return each file's
 * fully resolved content in delimited blocks. On success the files are written
 * back, staged, and the merge is concluded non-interactively. Re-throws when
 * the aux CLI itself is unavailable (`ClaudeCliUnavailableError` — timeout,
 * spawn failure, or a CLI-reported error) so the caller can record that cause
 * on the unresolved result (conflicts then withhold the PR). All other
 * failures (missing/markered file, git operation failure) return false.
 *
 * @param p - Worktree cwd, task id, base branch and conflicted files / 対象情報
 * @returns True when every conflict was resolved and the merge was committed / 解消成否
 */
export async function resolveConflictsWithAuxCli(p: {
  gitCwd: string;
  taskId: number;
  baseBranch: string;
  conflicts: string[];
}): Promise<boolean> {
  try {
    const { getAuxAiMode, sendAIMessage } = await import('../../utils/ai-client');
    if (getAuxAiMode() === 'off') {
      log.warn({ taskId: p.taskId }, '[base-sync] aux AI disabled — cannot auto-resolve conflicts');
      return false;
    }

    const { readFile, writeFile } = await import('fs/promises');
    const { join } = await import('path');

    const sections: string[] = [];
    for (const file of p.conflicts) {
      const content = await readFile(join(p.gitCwd, file), 'utf8');
      sections.push(`<<<RAPITAS_FILE: ${file}>>>\n${content}\n<<<RAPITAS_FILE_END>>>`);
    }
    const filesBlock = sections.join('\n\n');
    if (filesBlock.length > MAX_CONFLICT_PROMPT_CHARS) {
      log.warn(
        { taskId: p.taskId, chars: filesBlock.length },
        '[base-sync] conflicted content too large for bounded aux resolution',
      );
      return false;
    }

    // Task context so the resolver keeps THIS task's intent when merging.
    let taskTitle = '';
    try {
      const { prisma } = await import('../../config');
      const task = await prisma.task.findUnique({
        where: { id: p.taskId },
        select: { title: true },
      });
      taskTitle = task?.title ?? '';
    } catch {
      // Context is best-effort — resolution can proceed without the title.
    }

    const systemPrompt = [
      'You are resolving git merge conflicts inside a feature branch worktree.',
      `The branch implements task #${p.taskId}${taskTitle ? ` (${taskTitle})` : ''}; the base branch "${p.baseBranch}" was just merged in and left conflict markers.`,
      "Resolve EVERY file below by integrating BOTH sides: keep the base branch changes AND this task's changes (both are additive features unless they are true alternatives).",
      'Return each file COMPLETE (full content, not a diff), wrapped EXACTLY as:',
      '<<<RAPITAS_FILE: relative/path>>>',
      '...full resolved file content...',
      '<<<RAPITAS_FILE_END>>>',
      'No conflict markers (<<<<<<<, =======, >>>>>>>) may remain. Output ONLY the file blocks.',
    ].join('\n');

    const response = await sendAIMessage({
      // Sonnet only on the CLI path — the paid-API path needs a full model id,
      // so leave it to its default there.
      model: getAuxAiMode() === 'cli' ? 'sonnet' : undefined,
      messages: [{ role: 'user', content: filesBlock }],
      systemPrompt,
      maxTokens: 32_000,
    });

    const resolved = new Map<string, string>();
    for (const m of response.content.matchAll(FILE_BLOCK_RE)) {
      resolved.set(m[1].replace(/\\/g, '/'), m[2]);
    }
    // Validate every file before writing any, so a rejected later file leaves the worktree untouched.
    const toWrite: Array<{ file: string; bytes: Buffer }> = [];
    for (const file of p.conflicts) {
      const content = resolved.get(file.replace(/\\/g, '/'));
      if (content === undefined || /^(<{7}|={7}|>{7})/m.test(content)) {
        log.warn({ taskId: p.taskId, file }, '[base-sync] aux resolution missing/markered file');
        return false;
      }
      // NUL never appears in source text; an oversized reply is a runaway model output.
      // Re-encode to a fresh byte buffer first: the cap must count UTF-8 bytes, and the buffer, not
      // the model's string, is what reaches the file.
      const bytes = Buffer.from(content, 'utf8');
      if (bytes.length > MAX_RESOLVED_FILE_BYTES || bytes.includes(0)) {
        log.warn({ taskId: p.taskId, file }, '[base-sync] aux resolution content rejected');
        return false;
      }
      toWrite.push({ file, bytes });
    }
    for (const { file, bytes } of toWrite) {
      await writeFile(join(p.gitCwd, file), bytes);
    }
    // The model's whole-file rewrite slips on formatting; the re-verify then
    // fails on format=NG for correct code (task 1036). Formatting is
    // mechanical — apply it before staging instead of failing on it.
    const { formatResolvedFiles } = await import('./pre-pr-base-sync-format');
    await formatResolvedFiles(p.gitCwd, p.conflicts);

    const { runGitCommand } = await import('../github/git-exec');
    await runGitCommand(['add', '-A'], p.gitCwd);
    // core.editor=true keeps `merge --continue` non-interactive (it otherwise
    // opens an editor for the merge commit message). skipLog suppresses the
    // generic runGitCommand ERROR log — a failure here is fully handled by
    // the catch below (log.warn at line ~176), same rationale as the
    // merge --abort calls in syncBaseIntoBranch (task 689).
    await runGitCommand(['-c', 'core.editor=true', 'merge', '--continue'], p.gitCwd, {
      skipLog: true,
    });
    return true;
  } catch (err) {
    if (err instanceof Error && err.name === 'ClaudeCliUnavailableError') {
      log.warn(
        { err, taskId: p.taskId },
        '[base-sync] aux CLI unavailable — propagating its cause to the caller',
      );
      throw err;
    }
    log.warn({ err, taskId: p.taskId }, '[base-sync] aux conflict resolution failed');
    return false;
  }
}
