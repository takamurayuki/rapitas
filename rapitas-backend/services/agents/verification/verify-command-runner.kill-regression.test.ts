/**
 * verify-command-runner kill regression (task 1912)
 *
 * Pins the time budget of the spawn-identity read that a timeout kill depends on.
 * Not responsible for the real-process kill, which verify-command-runner.kill.test.ts covers.
 */
import { describe, expect, test } from 'bun:test';
import type { ChildProcess } from 'child_process';
import { EventEmitter } from 'events';
import {
  IDENTITY_WAIT_MARGIN_MS,
  IDENTITY_WAIT_MS,
  killChildTreeVerifiedAsync,
  recordSpawnIdentity,
} from '../process-kill/verified-kill';
import { msToTicks } from '../../../../scripts/process-kill/verified-kill.cjs';
import type {
  KillAuditEntry,
  KillDeps,
  ProcessRow,
} from '../../../../scripts/process-kill/verified-kill.cjs';
import {
  READ_ASYNC_TIMEOUT_MS,
  READ_BATCH_MS,
  readIdentityBatched,
} from '../../../../scripts/process-kill/verified-kill.cjs';

describe('spawn identity read budget (task 1912)', () => {
  // NOTE: One PowerShell table read measured ~3.5 s on a Windows host with Defender
  // active. The persistent reader gets at most half the budget before the one-shot
  // fallback gets the rest, so a 5 s ceiling left the fallback ~2.5 s, the read
  // failed (identity-read-failed) and the grandchild was audited as unresolved.
  const SLOW_ONE_SHOT_READ_MS = 6_000;

  test('the ceiling leaves the one-shot fallback room for a slow PowerShell read', async () => {
    let seen: number | undefined;
    // readIdentityBatched's batch timer is unref'd; keep the loop alive until it fires.
    const keepAlive = setInterval(() => {}, 50);
    const identity = await readIdentityBatched(4242, {
      readTable: async (opts: { timeoutMs?: number }) => {
        seen = opts.timeoutMs;
        return { rows: [{ pid: 4242, birth: 'b', exe: 'node.exe' }], portOwners: [] };
      },
    } as never);
    clearInterval(keepAlive);
    expect(identity).toMatchObject({ pid: 4242, birth: 'b' });
    expect(seen).toBeGreaterThanOrEqual(2 * SLOW_ONE_SHOT_READ_MS);
  });

  // Entry point: killChildTreeVerifiedAsync, the call runCmd's timeout makes through killProcessTree.
  // The identity read is slower than the old 5 s wait but finishes inside the new one, so the
  // tree must be verified and stopped by PID, not downgraded to a handle kill.
  // NOTE: 7 s is fixed on purpose: it does not follow the ceiling, so putting the ceiling back to the old
  // 5 s makes this case fail at the entry point (the read is rejected at 5 s). The second case probes the
  // current ceiling's own edge.
  test.each([
    ['a fixed 7 s read (slower than the old 5 s ceiling)', 7_000],
    ['a read 100 ms under the current ceiling', READ_ASYNC_TIMEOUT_MS - 100],
  ])(
    '%s still yields a verified, audited stop',
    async (_label, needed) => {
      const T0 = Date.parse('2026-12-01T00:00:00Z');
      const kills: string[] = [];
      const child = Object.assign(new EventEmitter(), {
        pid: 6001,
        exitCode: null,
        signalCode: null,
        kill: (signal?: string) => {
          kills.push(String(signal));
          return true;
        },
      }) as unknown as ChildProcess;
      const executed: number[] = [];
      const audits: KillAuditEntry[] = [];
      const deps: KillDeps = {
        readTable: async () => ({
          rows: [
            { pid: 6001, ppid: 1, birth: msToTicks(T0), exe: 'cmd.exe', cmd: 'cmd.exe /d /s /c x' },
          ],
          portOwners: [],
        }),
        execute: async (targets) => {
          executed.push(...targets.map((t) => t.pid));
          return targets.map((t) => ({ pid: t.pid, result: 'killed' as const }));
        },
        audit: (entry) => {
          audits.push(entry);
          return null;
        },
        warn: () => {},
        now: () => T0 + 60_000,
      };
      // The real readIdentityBatched runs, with a table read that needs `needed` ms and fails at the
      // ceiling it is given, like the real reader.
      const slowTable = (opts: { timeoutMs?: number }) =>
        new Promise<{ rows: ProcessRow[]; portOwners: number[] }>((resolve, reject) => {
          if ((opts.timeoutMs ?? 0) < needed) {
            setTimeout(() => reject(new Error('read timed out')), opts.timeoutMs ?? 0);
            return;
          }
          setTimeout(
            () =>
              resolve({
                rows: [
                  { pid: 6001, ppid: 1, birth: msToTicks(T0), exe: 'cmd.exe', cmd: 'cmd.exe' },
                ],
                portOwners: [],
              }),
            needed,
          );
        });
      void recordSpawnIdentity(child, {
        read: (pid) => readIdentityBatched(pid, { readTable: slowTable as never }),
      });
      const report = await killChildTreeVerifiedAsync(child, 'verify-command-runner', 'timeout', {
        deps,
      });
      expect(executed).toEqual([6001]);
      expect(kills).toEqual([]);
      expect(report.targets[0]).toMatchObject({ spec: 'root', result: 'killed' });
      expect(audits.some((a) => a.targets.some((t) => t.result === 'unresolved'))).toBe(false);
    },
    40_000,
  );
});

describe('kill-time identity wait vs read ceiling (task 1912)', () => {
  test('the stop wait is derived from the read ceiling plus batch window plus a positive margin', () => {
    expect(IDENTITY_WAIT_MARGIN_MS).toBeGreaterThan(0);
    expect(IDENTITY_WAIT_MS).toBe(READ_ASYNC_TIMEOUT_MS + READ_BATCH_MS + IDENTITY_WAIT_MARGIN_MS);
  });
});
