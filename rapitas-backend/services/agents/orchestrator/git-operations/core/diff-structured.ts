/**
 * GitOperations — Structured Diff
 *
 * Provides a per-file structured diff format including addition/deletion counts
 * and patch text for each changed file.
 * Not responsible for committing, branching, or worktree management.
 */

import { exec } from 'child_process';
import { existsSync } from 'fs';
import { readFile } from 'fs/promises';
import { join } from 'path';
import { promisify } from 'util';
import { createLogger } from '../../../../../config/logger';
import { resolveBaseRef } from './base-ref/resolve-base-ref';

const execAsync = promisify(exec);
const logger = createLogger('git-operations/diff-structured');

// NOTE: Split out for the file-size limit; re-exported so callers and their
// mock.module of this file keep one import path.
export { resolveBaseRef };

/** Options of getDiff; not exported (mock.module of this file returns getDiff only). */
type GetDiffOptions = { strict?: boolean };

/** A single file's change record from getDiff. */
export type FileDiffRecord = {
  filename: string;
  status: string;
  additions: number;
  deletions: number;
  patch?: string;
};

/**
 * Get diff in a structured per-file format with addition/deletion counts and patch text.
 * Combines staged, unstaged, and untracked files into a unified result.
 *
 * @param workingDirectory - Directory to diff / diffを取得するディレクトリ
 * @param pathExists - Predicate to check directory existence; injected in tests to avoid real fs / テストで実fsを回避するための存在チェック関数
 * @param preferredBaseBranch - The branch this task's worktree was actually cut from, when known (e.g. `AgentExecutionConfig.targetBranch`); tried before the develop/main/master guess / このタスクの実際の分岐元ブランチ（既知の場合、推測より優先）
 * @param options - `strict: true` throws when the diff cannot be fetched instead of returning [] / 取得失敗を例外で返すか
 * @returns Array of file change records / ファイル変更レコードの配列
 * @throws {Error} Only with `strict: true`: missing directory or a failed git listing call / 厳密取得時の取得失敗
 */
export async function getDiff(
  workingDirectory: string,
  pathExists: (p: string) => boolean = existsSync,
  preferredBaseBranch?: string | null,
  options?: GetDiffOptions,
): Promise<FileDiffRecord[]> {
  if (!workingDirectory || !pathExists(workingDirectory)) {
    logger.warn({ workingDirectory }, 'Working directory does not exist — skipping diff');
    // NOTE: Task 1583 F4 — a strict caller (verify-round) must tell this apart from "no changes".
    if (options?.strict)
      throw new Error(`getDiff(strict): working directory missing: ${workingDirectory}`);
    return [];
  }

  const files: FileDiffRecord[] = [];

  try {
    const baseRef = await resolveBaseRef(workingDirectory, preferredBaseBranch);

    const fileMap = new Map<string, { additions: number; deletions: number; status: string }>();

    const parseNumstat = (numstat: string) => {
      numstat
        .split('\n')
        .filter(Boolean)
        .forEach((line) => {
          const parts = line.split('\t');
          if (parts.length >= 3) {
            const additions = parseInt(parts[0]!, 10) || 0;
            const deletions = parseInt(parts[1]!, 10) || 0;
            const filename = parts[2]!;
            const existing = fileMap.get(filename);
            fileMap.set(filename, {
              additions: (existing?.additions || 0) + additions,
              deletions: (existing?.deletions || 0) + deletions,
              status: existing?.status || 'modified',
            });
          }
        });
    };

    if (baseRef) {
      // `git diff <base>` compares the fork-point commit to the WORKING TREE, so
      // it captures the agent's committed changes AND any uncommitted work in one
      // pass — this is what makes the real source files appear even after the
      // agent has committed mid-run.
      const { stdout: numstat } = await execAsync(`git diff ${baseRef} --numstat`, {
        cwd: workingDirectory,
        encoding: 'utf8',
        maxBuffer: 10 * 1024 * 1024,
      });
      const { stdout: nameStatus } = await execAsync(`git diff ${baseRef} --name-status`, {
        cwd: workingDirectory,
        encoding: 'utf8',
        maxBuffer: 10 * 1024 * 1024,
      });
      parseNumstat(numstat);
      nameStatus
        .split('\n')
        .filter(Boolean)
        .forEach((line) => {
          const parts = line.split('\t');
          const code = parts[0]?.charAt(0) ?? 'M';
          // Renames/copies (R###/C###) put the new path in the last column.
          const filename = (parts.length >= 3 ? parts[parts.length - 1] : parts[1]) || '';
          if (!filename) return;
          let fileStatus = 'modified';
          if (code === 'A') fileStatus = 'added';
          else if (code === 'D') fileStatus = 'deleted';
          else if (code === 'R') fileStatus = 'renamed';
          const existing = fileMap.get(filename);
          if (existing) existing.status = fileStatus;
          else fileMap.set(filename, { additions: 0, deletions: 0, status: fileStatus });
        });
    } else {
      // No known base branch (e.g. a detached repo) — fall back to the
      // working-tree-only diff (staged + unstaged).
      const { stdout: stagedNumstat } = await execAsync('git diff --cached --numstat', {
        cwd: workingDirectory,
        encoding: 'utf8',
      });
      const { stdout: unstagedNumstat } = await execAsync('git diff --numstat', {
        cwd: workingDirectory,
        encoding: 'utf8',
      });
      const { stdout: status } = await execAsync('git status --porcelain', {
        cwd: workingDirectory,
        encoding: 'utf8',
      });
      parseNumstat(stagedNumstat);
      parseNumstat(unstagedNumstat);
      status
        .split('\n')
        .filter(Boolean)
        .forEach((line) => {
          const statusCode = line.substring(0, 2);
          const filename = line.substring(3);
          const existing = fileMap.get(filename);
          let fileStatus = 'modified';
          if (statusCode.includes('A') || statusCode.includes('?')) {
            fileStatus = 'added';
          } else if (statusCode.includes('D')) {
            fileStatus = 'deleted';
          } else if (statusCode.includes('R')) {
            fileStatus = 'renamed';
          }
          if (existing) {
            existing.status = fileStatus;
          } else {
            fileMap.set(filename, { additions: 0, deletions: 0, status: fileStatus });
          }
        });
    }

    // Untracked new files are never part of `git diff` — collect them separately.
    // ls-files respects .gitignore / git exclude, so `.wf-tmp*` stays out here.
    const { stdout: untracked } = await execAsync('git ls-files --others --exclude-standard', {
      cwd: workingDirectory,
      encoding: 'utf8',
    });
    const untrackedFiles = new Set<string>();
    untracked
      .split('\n')
      .filter(Boolean)
      .forEach((filename) => {
        if (!fileMap.has(filename)) {
          fileMap.set(filename, { additions: 0, deletions: 0, status: 'added' });
          untrackedFiles.add(filename);
        }
      });

    // Defensively drop the agent's transient `.wf-*` files (`.wf-tmp.md`,
    // `.wf-concern.json`, …). They're added to the worktree git exclude (see
    // worktree-ops.ts), but if that exclude failed or wasn't applied in time the
    // file would otherwise surface as the ONLY "changed file" in the diff —
    // misleading the user into thinking the run produced nothing but a temp file.
    const isTransient = (name: string) => /(^|[\\/])\.wf-/.test(name);
    for (const key of [...fileMap.keys()]) {
      if (isTransient(key)) fileMap.delete(key);
    }

    // Patch against the same ref used for the file list. `git diff <ref> -- <f>`
    // yields nothing for an untracked file, which made real new files look
    // "+0/-0" to the reviewer (task 504) — read it and synthesize the patch.
    const diffRef = baseRef || 'HEAD';
    for (const [filename, info] of fileMap) {
      let patch = '';
      if (untrackedFiles.has(filename)) {
        try {
          const raw = await readFile(join(workingDirectory, filename), 'utf8');
          const lines = raw.length === 0 ? [] : raw.split('\n');
          // A trailing newline produces one empty trailing element from split —
          // that's the file's final line terminator, not an extra line of content.
          const lineCount = raw.endsWith('\n') ? lines.length - 1 : lines.length;
          info.additions = lineCount;
          info.deletions = 0;
          patch = [
            `diff --git a/${filename} b/${filename}`,
            'new file mode 100644',
            '--- /dev/null',
            `+++ b/${filename}`,
            `@@ -0,0 +1,${lineCount} @@`,
            ...lines.slice(0, raw.endsWith('\n') ? -1 : undefined).map((l) => `+${l}`),
          ].join('\n');
        } catch {
          // Binary file, permission error, or already-deleted — leave the
          // additions/deletions/patch at their pre-existing (zero) values
          // rather than fail the whole diff.
        }
      } else {
        try {
          const { stdout: filePatch } = await execAsync(`git diff ${diffRef} -- "${filename}"`, {
            cwd: workingDirectory,
            encoding: 'utf8',
            maxBuffer: 5 * 1024 * 1024,
          });
          patch = filePatch;
        } catch {
          // intentionally ignore - proceed with empty patch if diff fails
        }
      }

      files.push({
        filename,
        status: info.status,
        additions: info.additions,
        deletions: info.deletions,
        patch: patch || undefined,
      });
    }

    // NOTE (determinism): fileMap's iteration order follows raw `git diff`
    // output order, which is not guaranteed stable (rename detection, index
    // state, git version can all reorder it). The verifier and adversarial
    // diff-review read this list as part of the agent-visible context, so
    // sort by filename to make it reproducible run-to-run regardless of git's
    // internal ordering.
    // filenames are unique within a single diff, so the localeCompare sort has
    // no ties to resolve — it is fully deterministic.
    // determinism-ok: unique filenames per diff, no ties.
    files.sort((a, b) => a.filename.localeCompare(b.filename));

    return files;
  } catch (error) {
    logger.error({ err: error }, 'Failed to get diff');
    if (options?.strict) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`getDiff(strict): ${message}`, { cause: error });
    }
    return [];
  }
}
