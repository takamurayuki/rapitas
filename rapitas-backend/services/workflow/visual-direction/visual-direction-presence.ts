/**
 * visual-direction-presence
 *
 * Whether a project already has a document under docs/, on its authoritative
 * branch or in its working tree (task 2061). Unlike readProjectDoc it never
 * turns a failed read into "not there": that would ask a person to choose over
 * rules the project already has. Not responsible for reading the content.
 */
import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 20_000;

async function onOrigin(dir: string, branch: string, path: string): Promise<boolean> {
  const git = (args: string[]) =>
    execFileAsync('git', args, { cwd: dir, encoding: 'utf8', timeout: GIT_TIMEOUT_MS });
  // A failed fetch leaves the existing ref, which is still worth reading.
  await git(['fetch', 'origin', branch, '--quiet']).catch(() => {});
  try {
    await git(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`]);
  } catch (err) {
    // NOTE: Exit 1 means no such ref (no remote yet). Anything else is a failed read.
    if ((err as { code?: unknown }).code === 1) return false;
    throw err;
  }
  const { stdout } = await git(['ls-tree', `origin/${branch}`, '--', path]);
  return stdout.trim() !== '';
}

/**
 * Judge whether `docs/<fileName>` exists.
 *
 * @param workingDirectory - Project directory / プロジェクトのディレクトリ
 * @param fileName - File under docs/ / docs 配下のファイル名
 * @param defaultBranch - Branch the documents are authoritative on / 正となるブランチ
 * @param statFile - File lookup, replaced only by tests / テストで差し替える照会
 * @returns True when present, false only when confirmed absent / 無いと確かめたときだけ false
 * @throws {Error} git or the file system could not answer / 読み取りに失敗したとき
 */
export async function projectDocExists(
  workingDirectory: string,
  fileName: string,
  defaultBranch?: string | null,
  statFile: (path: string) => Promise<unknown> = stat,
): Promise<boolean> {
  const branch = defaultBranch?.trim();
  if (branch && (await onOrigin(workingDirectory, branch, `docs/${fileName}`))) return true;
  try {
    await statFile(join(workingDirectory, 'docs', fileName));
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw err;
  }
}
