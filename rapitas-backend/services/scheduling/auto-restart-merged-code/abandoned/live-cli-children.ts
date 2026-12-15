/**
 * live-cli-children
 *
 * Reads which tasks have a live cli-agent child, from the PID files. Read-only:
 * it neither stops processes nor cleans the files up.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { PID_DIR, isProcessAlive } from '../../../agents/process-reap/pid-files';

/**
 * Task ids of the live cli-agent children, without touching the PID files.
 *
 * Unlike countLiveTrackedProcesses it never turns a read failure into "none".
 *
 * @param pidDir - PID file directory / PIDファイルのディレクトリ
 * @param isAlive - Liveness check / 生存確認
 * @returns One item per live child, null without a task id / 生存中の子ごとのタスクID（無ければnull）
 * @throws {Error} When the directory or a PID file cannot be read or parsed / 読めない・壊れている場合
 */
export function readLiveCliChildTaskIds(
  pidDir: string = PID_DIR,
  isAlive: (pid: number) => boolean = isProcessAlive,
): Array<number | null> {
  let files: string[];
  try {
    files = readdirSync(pidDir);
  } catch (error) {
    // No directory means nothing was ever spawned; anything else is "unreadable".
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const taskIds: Array<number | null> = [];
  for (const file of files) {
    if (!file.startsWith('cli-agent-') || !file.endsWith('.pid')) continue;
    const info = JSON.parse(readFileSync(join(pidDir, file), 'utf-8')) as {
      pid?: unknown;
      taskId?: unknown;
    } | null;
    if (typeof info?.pid !== 'number') throw new Error(`Unreadable PID file: ${file}`);
    if (!isAlive(info.pid)) continue;
    const { taskId } = info;
    taskIds.push(
      typeof taskId === 'number' && Number.isSafeInteger(taskId) && taskId > 0 ? taskId : null,
    );
  }
  return taskIds;
}
