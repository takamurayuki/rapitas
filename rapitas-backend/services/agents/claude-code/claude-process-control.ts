/**
 * ClaudeCodeAgent Process Control
 *
 * Stopping the CLI child process and checking that one can be started at all
 * (working directory, CLI availability). Moved unchanged out of agent-core.ts
 * to keep that file under the 300-line limit; not responsible for agent state.
 */
import type { ChildProcess } from 'child_process';
import { createLogger } from '../../../config/logger';
import { killChildTreeVerified } from '../process-kill/verified-kill';
import { checkClaudeAvailable } from './cli-utils';

// Same logger name as agent-core, so log filters keyed on it keep matching.
const logger = createLogger('claude-code-agent');

/**
 * Gracefully stops the process when a question is detected.
 * Uses the identity-verified tree kill on Windows, SIGTERM on Unix.
 *
 * @param child - The CLI process, if any / CLI の子プロセス
 * @param logPrefix - Agent log prefix / ログの接頭辞
 */
export function killForQuestion(child: ChildProcess | null, logPrefix: string): void {
  if (!child || child.killed) return;

  if (process.platform === 'win32') {
    // NOTE: Was `taskkill /PID <pid> /T /F` by PID alone (task 1575). The
    // shared kill checks the PID is still this child (spawn window) and walks
    // the tree by birth order; it falls back to the child handle itself.
    const pid = child.pid;
    killChildTreeVerified(child, 'claude-code:question', 'question detected');
    logger.info(`${logPrefix} Process ${pid} stopped (question detected)`);
  } else {
    child.kill('SIGTERM');
  }
}

/**
 * Stops the process on request.
 *
 * @param current - Reads the agent's process; it may be cleared while waiting / 現在の子プロセス
 * @param logPrefix - Agent log prefix / ログの接頭辞
 */
export async function stopProcess(
  current: () => ChildProcess | null,
  logPrefix: string,
): Promise<void> {
  const child = current();
  if (!child) return;
  if (process.platform === 'win32') {
    // NOTE: Identity-verified tree kill instead of `taskkill /T /F` by PID (task 1575).
    const pid = child.pid;
    killChildTreeVerified(child, 'claude-code:stop', 'stop requested');
    logger.info(`${logPrefix} Process ${pid} stopped`);
    return;
  }
  // On Unix, send SIGINT for graceful shutdown
  child.kill('SIGINT');

  // Send SIGTERM if still running after 5 seconds
  await new Promise<void>((resolve) => {
    const checkInterval = setInterval(() => {
      const now = current();
      if (!now || now.killed) {
        clearInterval(checkInterval);
        resolve();
      }
    }, 100);

    setTimeout(() => {
      const now = current();
      if (now && !now.killed) {
        now.kill('SIGTERM');
      }
      clearInterval(checkInterval);
      resolve();
    }, 5000);
  });
}

/** Why `dir` cannot be used as a working directory, or null when it can. */
async function directoryProblem(dir: string): Promise<string | null> {
  try {
    const fs = await import('fs/promises');
    const stats = await fs.stat(dir);
    return stats.isDirectory() ? null : `Working directory is not a directory: ${dir}`;
  } catch {
    return `Working directory does not exist: ${dir}`;
  }
}

/**
 * What stops an execution from spawning the CLI.
 *
 * @param workDir - Directory the CLI would run in / 実行ディレクトリ
 * @returns The error message, or null when the CLI can be spawned / 起動できないときの理由
 */
export async function findSpawnBlocker(workDir: string): Promise<string | null> {
  const problem = await directoryProblem(workDir);
  if (problem) return problem;
  return (await checkClaudeAvailable()) ? null : 'Claude Code CLI not found.';
}

/**
 * Configuration errors of an agent.
 *
 * @param workingDirectory - Configured directory, if any / 設定されたディレクトリ
 * @returns Validity and the errors / 妥当性とエラー
 */
export async function validateClaudeConfig(
  workingDirectory: string | undefined,
): Promise<{ valid: boolean; errors: string[] }> {
  const errors: string[] = [];
  if (!(await checkClaudeAvailable())) {
    errors.push('Claude Code CLI is not installed or not available in PATH');
  }
  if (workingDirectory) {
    const problem = await directoryProblem(workingDirectory);
    if (problem) errors.push(problem);
  }
  return { valid: errors.length === 0, errors };
}
