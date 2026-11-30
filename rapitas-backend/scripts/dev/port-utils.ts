/**
 * Port Utilities
 *
 * Cross-platform helpers for killing processes that hold a TCP port.
 * Used by dev-server.ts during startup to clear zombie processes.
 */
import { spawnSync } from 'bun';
import { createLogger } from '../../config/logger';
import {
  ALLOW_OWN_BACKEND,
  readTableSync,
  ticksToMs,
  verifiedKillSync,
} from '../../../scripts/process-kill/verified-kill.cjs';
import type {
  KillDeps,
  KillReport,
  ProcessTable,
} from '../../../scripts/process-kill/verified-kill.cjs';

const pinoLog = createLogger('dev');

const log = {
  info: (msg: string) => pinoLog.info(msg),
  success: (msg: string) => pinoLog.info(msg),
  warn: (msg: string) => pinoLog.warn(msg),
  error: (msg: string) => pinoLog.error(msg),
};

/**
 * Kills all processes listening on the specified TCP port.
 * Finds them with `netstat` on Windows and `lsof` on POSIX, then stops them
 * through the shared identity-verified kill (task 1575): a PID is killed only
 * if its process was born before it was selected, so a PID reused after the
 * listing is never taken, and its tree is walked by birth order.
 *
 * @param port - Port number to clear / クリアするポート番号
 */
export async function killProcessesOnPort(port: number): Promise<void> {
  const isWindows = process.platform === 'win32';

  try {
    if (isWindows) {
      const netstatResult = spawnSync({
        cmd: ['netstat', '-ano'],
        stdout: 'pipe',
        stderr: 'pipe',
      });

      const output = new TextDecoder().decode(netstatResult.stdout as unknown as ArrayBuffer);
      const selectedAt = Date.now();
      const lines = output.split('\n');
      const pids = new Set<number>();

      for (const line of lines) {
        if (
          line.includes(`:${port}`) &&
          (line.includes('LISTENING') ||
            line.includes('ESTABLISHED') ||
            line.includes('TIME_WAIT') ||
            line.includes('CLOSE_WAIT'))
        ) {
          const parts = line.trim().split(/\s+/);
          const pid = parseInt(parts[parts.length - 1], 10);
          if (pid && pid > 0 && pid !== process.pid) {
            pids.add(pid);
          }
        }
      }

      killPortOwners(port, [...pids], selectedAt);

      if (pids.size > 0) {
        // Wait for port to be released
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    } else {
      // Linux/macOS: lsof + kill
      const lsofResult = spawnSync({
        cmd: ['lsof', '-t', `-i:${port}`],
        stdout: 'pipe',
        stderr: 'pipe',
      });

      const output = new TextDecoder().decode(lsofResult.stdout as unknown as ArrayBuffer).trim();
      const selectedAt = Date.now();
      if (output) {
        const pids = output
          .split('\n')
          .map((p) => parseInt(p, 10))
          .filter((p) => p > 0 && p !== process.pid);

        killPortOwners(port, pids, selectedAt);

        if (pids.length > 0) {
          await new Promise((resolve) => setTimeout(resolve, 1000));
        }
      }
    }
  } catch (error) {
    log.warn(`Error during port cleanup: ${error}`);
  }
}

/**
 * Stop the processes that held a port when it was listed.
 *
 * NOTE: This runs before a backend starts and its job is to clear a stale
 * backend from its own port, so it is one of the four sources allowed to stop
 * rapitas's own backend. The 3001 listener is stopped only when it is born
 * before the listing, runs as bun / rapitas-backend and carries the backend
 * command-line marker; anything else on the port is refused and warned about.
 *
 * @param port - Port being cleared / 対象ポート
 * @param pids - Holders found by netstat/lsof / ポートの持ち主
 * @param selectedAt - When the listing was taken / 一覧を取った時刻
 * @param deps - Test injection (table, executor, audit) / テスト用の注入
 * @returns The kill report, or null when there was nothing to stop / 停止の結果
 */
export function killPortOwners(
  port: number,
  pids: number[],
  selectedAt: number,
  deps: KillDeps = {},
): KillReport | null {
  if (pids.length === 0) return null;
  log.info(`Killing processes on port ${port} (PID: ${pids.join(', ')})...`);
  // NOTE: netstat/lsof give bare PIDs. Their identities come from one table
  // read; only a process born before the listing keeps its identity, so a PID
  // reused after it has none and is refused (task 1575). The kill re-checks
  // birth and exe through the process handle.
  let table: ProcessTable | null = null;
  try {
    table = (deps.readTableSync ?? readTableSync)({ withPort: true, timeoutMs: 10_000 });
  } catch {
    table = null;
  }
  const rows = new Map((table?.rows ?? []).map((r) => [r.pid, r]));
  const targets = pids.map((pid) => {
    const row = rows.get(pid);
    const bornMs = row ? ticksToMs(row.birth) : NaN;
    return row && bornMs <= selectedAt
      ? { pid, birth: row.birth, exe: row.exe, spec: `port-${port}` }
      : { pid, spec: `port-${port}` };
  });
  const report = verifiedKillSync(
    {
      targets,
      ...(table ? { table } : {}),
      tree: true,
      source: 'backend-port-free',
      reason: `free port ${port}`,
      backendPolicy: ALLOW_OWN_BACKEND,
      timeoutMs: 10_000,
    },
    { warn: (msg) => log.warn(msg), ...deps },
  );
  for (const pid of report.killed) log.success(`Process (PID: ${pid}) terminated`);
  return report;
}
