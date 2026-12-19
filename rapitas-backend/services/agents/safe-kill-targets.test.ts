/**
 * safe-kill-targets.test
 *
 * On 2026-11-27 and again on 2026-11-29 10:15, a phase-end reap ran
 * `taskkill /F /T` on a recorded PID that the OS had given to a session process,
 * and explorer.exe, Windows Terminal, the desktop app and ten user services died.
 * A kill root must be a process the agents start, and the OS session must never be one.
 */
import { describe, expect, test } from 'bun:test';
import { partitionKillTargets } from './safe-kill-targets';
import { AUX_JOB_LAUNCHER_NAME } from '../../utils/ai-client/windows-aux-job-binary';

const snapshot = [
  { pid: 100, ppid: 1, cmd: 'C:\\Windows\\explorer.exe', name: 'explorer.exe' },
  { pid: 200, ppid: 1, cmd: 'svchost.exe -k UnistackSvcGroup', name: 'svchost.exe' },
  { pid: 300, ppid: 1, cmd: 'node scripts/x.cjs', name: 'node.exe' },
  { pid: 400, ppid: 1, cmd: 'bun test', name: 'bun.exe' },
  {
    pid: 500,
    ppid: 1,
    cmd: '"C:\\Program Files\\WindowsApps\\WindowsTerminal.exe"',
    name: 'WindowsTerminal.exe',
  },
  { pid: 600, ppid: 1, cmd: 'rapitas.exe', name: 'rapitas.exe' },
  { pid: 700, ppid: 1, cmd: 'claude --print', name: 'claude.exe' },
];

describe('partitionKillTargets', () => {
  test('a reused PID now owned by explorer.exe or svchost.exe is never a kill root', () => {
    const { safe, refused } = partitionKillTargets(snapshot, [100, 200]);
    expect(safe).toEqual([]);
    expect(refused.map((r) => r.pid)).toEqual([100, 200]);
  });

  test('the terminal and the desktop app are never kill roots', () => {
    expect(partitionKillTargets(snapshot, [500, 600]).safe).toEqual([]);
  });

  test('processes the agents start stay killable', () => {
    expect(partitionKillTargets(snapshot, [300, 400, 700]).safe).toEqual([300, 400, 700]);
  });

  test('the auxiliary job launcher stays killable', () => {
    const rows = [{ pid: 800, ppid: 1, cmd: '', name: AUX_JOB_LAUNCHER_NAME }];
    expect(partitionKillTargets(rows, [800]).safe).toEqual([800]);
  });

  test('a PID missing from the snapshot is refused, not killed blind', () => {
    const { safe, refused } = partitionKillTargets(snapshot, [999]);
    expect(safe).toEqual([]);
    expect(refused).toEqual([{ pid: 999, name: null, reason: 'not-in-snapshot' }]);
  });

  test('an empty snapshot (enumeration failed) refuses everything', () => {
    expect(partitionKillTargets([], [300]).safe).toEqual([]);
  });
});
