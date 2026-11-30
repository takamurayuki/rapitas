/**
 * port-utils tests
 *
 * Task 1575, plan cases (g) and (h): freeing the backend port before a start
 * stops a stale rapitas backend that still matches its identity, and refuses a
 * reused PID or a foreign listener. No real process is killed: the table, the
 * executor and the audit are injected.
 */
import { describe, expect, test } from 'bun:test';
import { killPortOwners } from './port-utils';
import { msToTicks } from '../../../scripts/process-kill/verified-kill.cjs';
import type {
  KillAuditEntry,
  KillDeps,
  ProcessRow,
} from '../../../scripts/process-kill/verified-kill.cjs';

const T0 = Date.parse('2026-11-28T09:00:00Z');

function harness(rows: ProcessRow[], portOwners: number[]) {
  const executed: number[] = [];
  const audits: KillAuditEntry[] = [];
  const warns: string[] = [];
  const deps: KillDeps = {
    readTableSync: () => ({ rows, portOwners }),
    executeSync: (targets) => {
      executed.push(...targets.map((t) => t.pid));
      return targets.map((t) => ({ pid: t.pid, result: 'killed' as const }));
    },
    audit: (entry) => {
      audits.push(entry);
      return null;
    },
    warn: (msg) => {
      warns.push(msg);
    },
    now: () => T0 + 60_000,
  };
  return { deps, executed, audits, warns };
}

const staleBackend: ProcessRow = {
  pid: 4100,
  ppid: 1,
  birth: msToTicks(T0),
  exe: 'bun.exe',
  cmd: 'bun server-entry.ts',
};

describe('killPortOwners (backend-port-free)', () => {
  test('(g) stops the stale rapitas backend holding 3001', () => {
    const h = harness([staleBackend], [4100]);
    const report = killPortOwners(3001, [4100], T0 + 30_000, h.deps);
    expect(report?.killed).toEqual([4100]);
    expect(h.executed).toEqual([4100]);
    expect(h.audits[0].source).toBe('backend-port-free');
    expect(h.audits[0].backendPolicy).toBe('allow-verified-own-backend');
  });

  test('(h) a PID reused after the listing is refused and warned about', () => {
    const reused: ProcessRow = {
      ...staleBackend,
      exe: 'explorer.exe',
      birth: msToTicks(T0 + 90_000),
    };
    const h = harness([reused], [4100]);
    const report = killPortOwners(3001, [4100], T0 + 30_000, h.deps);
    expect(report?.killed).toEqual([]);
    expect(h.executed).toEqual([]);
    expect(report?.targets[0].result).toBe('refused');
    expect(h.warns.length).toBeGreaterThan(0);
  });

  test('(h) a foreign listener on 3001 is refused even when born before the listing', () => {
    const foreign: ProcessRow = { ...staleBackend, exe: 'node.exe', cmd: 'node other.js' };
    const h = harness([foreign], [4100]);
    const report = killPortOwners(3001, [4100], T0 + 30_000, h.deps);
    expect(h.executed).toEqual([]);
    expect(report?.targets[0].why).toBe('exe-mismatch');
  });

  test('nothing to stop: no table read and no audit', () => {
    const h = harness([], []);
    expect(killPortOwners(3001, [], T0, h.deps)).toBeNull();
    expect(h.audits).toEqual([]);
  });
});
