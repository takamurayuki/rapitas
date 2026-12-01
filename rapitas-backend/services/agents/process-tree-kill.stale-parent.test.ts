/**
 * process-tree-kill — the 2026-11-30 incident shape.
 *
 * A finished verifier's PID matched the parent PID that wininit.exe still
 * carries from the smss.exe instance that started it at boot (Windows never
 * rewrites a child's ParentProcessId). Walking by parent PID alone made the
 * whole service tree — 195 processes — kill targets, and the frontend dev
 * server and the agent worker died with it.
 */
import { describe, expect, test } from 'bun:test';
import { collectKillTargets, type ProcessSnapshotEntry } from './process-tree-kill';
import { partitionKillTargets } from './safe-kill-targets';

const DEAD_ROOT = 812; // the finished agent's PID, also the long-gone smss.exe's PID

const bootTree: ProcessSnapshotEntry[] = [
  {
    pid: 700,
    ppid: DEAD_ROOT,
    cmd: 'wininit.exe',
    birth: '100',
    exe: 'wininit.exe',
    name: 'wininit.exe',
  },
  {
    pid: 701,
    ppid: 700,
    cmd: 'services.exe',
    birth: '101',
    exe: 'services.exe',
    name: 'services.exe',
  },
  {
    pid: 702,
    ppid: 701,
    cmd: 'svchost.exe -k netsvcs',
    birth: '102',
    exe: 'svchost.exe',
    name: 'svchost.exe',
  },
  { pid: 703, ppid: 701, cmd: 'node next dev', birth: '900', exe: 'node.exe', name: 'node.exe' },
];

describe('collectKillTargets with a stale parent PID', () => {
  test('a root that is gone takes no descendants by parent PID', () => {
    expect([...collectKillTargets(bootTree, DEAD_ROOT)]).toEqual([]);
  });

  test('a live root that reuses the PID does not adopt processes older than itself', () => {
    const reused: ProcessSnapshotEntry = {
      pid: DEAD_ROOT,
      ppid: 4000,
      cmd: 'codex exec',
      birth: '5000',
      exe: 'codex.exe',
      name: 'codex.exe',
    };
    const child: ProcessSnapshotEntry = {
      pid: 900,
      ppid: DEAD_ROOT,
      cmd: 'node -e x',
      birth: '5001',
      exe: 'node.exe',
      name: 'node.exe',
    };
    expect([...collectKillTargets([...bootTree, reused, child], DEAD_ROOT)]).toEqual([900]);
  });
});

describe('the agent-executable guard behind the identity walk', () => {
  test('system processes are refused even if they reach the target list', () => {
    const { safe, refused } = partitionKillTargets(bootTree, [700, 701, 702, 703]);
    expect(safe).toEqual([703]);
    expect(refused.map((r) => r.pid)).toEqual([700, 701, 702]);
  });
});
