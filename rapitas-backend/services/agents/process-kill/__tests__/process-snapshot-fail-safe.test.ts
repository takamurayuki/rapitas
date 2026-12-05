/**
 * process-snapshot-fail-safe.test
 *
 * Task 1637: when every process-table read fails — including the re-read right
 * before a kill — killProcessTreeSafely runs no kill at all. child_process is
 * replaced through the shared binding, so no real process is read or stopped.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import * as childProcess from 'child_process';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { bindChildProcess, msToTicks } from '../../../../../scripts/process-kill/verified-kill.cjs';
import { killProcessTreeSafely, resetBackendProtectedPidsCache } from '../../agent-process-tracker';

// Every table read and kill goes through the fake below; nothing real is touched.
const PID = 987_654;
const identity = { pid: PID, birth: msToTicks(Date.now() - 60_000), exe: 'node.exe' };

let tableFails = true;
let tableEmpty = false;
const reads: string[] = [];
const kills: string[] = [];

const fakeSpawnSync = (_exe: string, args: string[]) => {
  const script = args.at(-1) ?? '';
  if (script.includes('$p.Kill()')) {
    kills.push(script);
    return { status: 0, stderr: '', stdout: JSON.stringify([{ pid: PID, result: 'killed' }]) };
  }
  reads.push(script);
  if (tableFails) return { status: 1, signal: null, stderr: 'CIM failed', stdout: '' };
  const rows = tableEmpty ? [] : [{ ...identity, ppid: 1, cmd: 'node agent' }];
  return {
    status: 0,
    stderr: '',
    stdout: JSON.stringify({ rows, portOwners: [], portOwnersKnown: true }),
  };
};

const originalPlatform = process.platform;
const originalAuditDir = process.env.RAPITAS_KILL_AUDIT_DIR;
let auditDir = '';

beforeAll(() => {
  auditDir = mkdtempSync(join(tmpdir(), 'snapshot-fail-safe-'));
  process.env.RAPITAS_KILL_AUDIT_DIR = auditDir;
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  bindChildProcess({ spawnSync: fakeSpawnSync });
});
afterAll(() => {
  bindChildProcess(childProcess);
  Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
  if (originalAuditDir === undefined) delete process.env.RAPITAS_KILL_AUDIT_DIR;
  else process.env.RAPITAS_KILL_AUDIT_DIR = originalAuditDir;
  resetBackendProtectedPidsCache();
  rmSync(auditDir, { recursive: true, force: true });
});
beforeEach(() => {
  reads.length = 0;
  kills.length = 0;
  resetBackendProtectedPidsCache();
});

describe('killProcessTreeSafely when the process table cannot be read', () => {
  test('kills nothing, even after re-reading', () => {
    tableFails = true;
    expect(killProcessTreeSafely(PID, { rootIdentity: identity })).toBe(false);
    expect(reads.length).toBeGreaterThanOrEqual(2);
    expect(kills).toHaveLength(0);
  });

  test('a table with zero rows kills nothing either', () => {
    tableFails = false;
    tableEmpty = true;
    expect(killProcessTreeSafely(PID, { rootIdentity: identity })).toBe(false);
    expect(reads.length).toBeGreaterThanOrEqual(2);
    expect(kills).toHaveLength(0);
    tableEmpty = false;
  });

  test('control: the same call kills once the table is readable', () => {
    tableFails = false;
    killProcessTreeSafely(PID, { rootIdentity: identity });
    expect(kills.length).toBeGreaterThan(0);
    expect(kills[0]).toContain(String(PID));
  });
});
