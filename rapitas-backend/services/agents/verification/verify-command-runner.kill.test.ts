/**
 * verify-command-runner.kill.test
 *
 * Task 1575: a timed-out verification command is stopped through the shared
 * identity-verified kill, not `taskkill /T /F` by PID, and only when the PID
 * still matches the exact identity recorded at spawn (process-priority.ts).
 * playwright-worker-client reaches the same killProcessTree, so this also
 * covers that path (plan cases a-g). When the PID cannot be verified nothing
 * is killed by PID: a live root is stopped through its handle only.
 *
 * Cases (a)-(g) inject the identity reader, the table, the executor and the
 * audit. The last case (Q3) really starts a shell with a grandchild under
 * runCmd, lets it time out, and checks that both are gone afterwards.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { EventEmitter } from 'events';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { ChildProcess } from 'child_process';
import { killProcessTree, runCmd } from './verify-command-runner';
import { spawnQuiet } from './quiet-verification';
import { killChildTreeVerifiedAsync, recordSpawnIdentity } from '../process-kill/verified-kill';
import { spawnLowPriorityUntracked } from '../process-priority';
import {
  identityMismatch,
  msToTicks,
  normExe,
  readTable,
} from '../../../../scripts/process-kill/verified-kill.cjs';
import type {
  KillAuditEntry,
  KillDeps,
  ProcessRow,
} from '../../../../scripts/process-kill/verified-kill.cjs';

const WINDOWS = process.platform === 'win32';

/**
 * Read the process table for test observation, retrying once when the PowerShell read is killed by its
 * own 8 s limit.
 *
 * NOTE: A loaded Windows host killed one such read with SIGTERM (task 1912). That read is only the test's
 * view of the process, not the kill under test, so one retry (same limit) keeps it from failing the test.
 */
async function readTableRetry(pids: number[]): Promise<Awaited<ReturnType<typeof readTable>>> {
  try {
    return await readTable({ pids, timeoutMs: 8_000 });
  } catch {
    return readTable({ pids, timeoutMs: 8_000 });
  }
}
const auditDir = mkdtempSync(join(tmpdir(), 'kill-audit-'));
const originalAuditDir = process.env.RAPITAS_KILL_AUDIT_DIR;
beforeAll(() => {
  process.env.RAPITAS_KILL_AUDIT_DIR = auditDir;
});
afterAll(() => {
  if (originalAuditDir === undefined) delete process.env.RAPITAS_KILL_AUDIT_DIR;
  else process.env.RAPITAS_KILL_AUDIT_DIR = originalAuditDir;
  rmSync(auditDir, { recursive: true, force: true });
});

const T0 = Date.parse('2026-11-28T10:00:00Z');

function fakeChild(pid: number, exited = false) {
  const kills: string[] = [];
  const child = Object.assign(new EventEmitter(), {
    pid,
    exitCode: exited ? 0 : null,
    signalCode: null,
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    kill: (s: string) => {
      kills.push(s);
      return true;
    },
  });
  return { child: child as unknown as ChildProcess, kills };
}

function harness(rows: ProcessRow[], portOwners: number[] = []) {
  const executed: number[] = [];
  const audits: KillAuditEntry[] = [];
  const deps: KillDeps = {
    readTable: async () => ({ rows, portOwners }),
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
  return { deps, executed, audits };
}

const row = (pid: number, bornMs: number, exe = 'cmd.exe'): ProcessRow => ({
  pid,
  ppid: 1,
  birth: msToTicks(bornMs),
  exe,
  cmd: `${exe} /d /s /c "bun test"`,
});

async function recorded(child: ChildProcess, bornMs: number, exe = 'cmd.exe') {
  await recordSpawnIdentity(child, {
    read: async (pid) => ({ pid, birth: msToTicks(bornMs), exe }),
  });
}

describe('verification command kill (task 1575)', () => {
  test('(a) the shared spawn entry reads the identity once, with the child pid', () => {
    const reads: number[] = [];
    const { child } = fakeChild(4321);
    spawnLowPriorityUntracked('cmd', [], {}, 'RAPITAS_VERIFY_QUIET', {
      platform: 'linux',
      spawn: () => child,
      setPriority: () => {},
      readIdentity: async (pid) => {
        reads.push(pid);
        return null;
      },
    });
    expect(reads).toEqual([4321]);
  });

  test('(b) a PID reused 1 s after spawn by explorer.exe is not killed (child exited)', async () => {
    const { child, kills } = fakeChild(5000);
    await recorded(child, T0);
    Object.assign(child, { exitCode: 1 });
    const h = harness([row(5000, T0 + 1_000, 'explorer.exe')]);
    const report = await killChildTreeVerifiedAsync(child, 'verify-command-runner', 'timeout', {
      deps: h.deps,
    });
    expect(h.executed).toEqual([]);
    expect(kills).toEqual([]);
    expect(report.targets[0]).toMatchObject({ result: 'refused', why: 'exe-mismatch' });
    expect(h.audits.some((a) => a.targets.some((t) => t.result === 'unresolved'))).toBe(true);
  });

  test('(b) an explorer.exe that took the PID an hour later is refused by birth too', async () => {
    const { child, kills } = fakeChild(5006);
    await recorded(child, T0);
    Object.assign(child, { exitCode: 1 });
    const h = harness([row(5006, T0 + 3_600_000, 'explorer.exe')]);
    const report = await killChildTreeVerifiedAsync(child, 'verify-command-runner', 'timeout', {
      deps: h.deps,
    });
    expect(report.targets[0].why).toBe('birth-mismatch');
    expect(h.executed).toEqual([]);
    expect(kills).toEqual([]);
  });

  test('(c) a matching identity is killed by PID and audited as killed', async () => {
    const { child, kills } = fakeChild(5001);
    await recorded(child, T0);
    const h = harness([row(5001, T0 + 400)]);
    const report = await killChildTreeVerifiedAsync(child, 'verify-command-runner', 'timeout', {
      deps: h.deps,
    });
    expect(h.executed).toEqual([5001]);
    expect(report.killed).toEqual([5001]);
    expect(kills).toEqual([]);
    expect(h.audits[0]).toMatchObject({ source: 'verify-command-runner' });
    expect(h.audits[0].targets[0].result).toBe('killed');
  });

  test('(d) no identity: no PID kill; the live root is stopped through its handle', async () => {
    const { child, kills } = fakeChild(5002);
    await recordSpawnIdentity(child, { read: async () => null });
    const h = harness([row(5002, T0 + 100)]);
    const report = await killChildTreeVerifiedAsync(child, 'verify-command-runner', 'timeout', {
      deps: h.deps,
    });
    expect(h.executed).toEqual([]);
    expect(kills).toEqual(['SIGKILL']);
    expect(report.targets.map((t) => [t.spec, t.result, t.why])).toEqual([
      ['root', 'killed-by-handle', 'no-spawn-identity'],
      ['descendants', 'unresolved', 'no-spawn-identity'],
    ]);
    expect(h.audits[0].targets[0].result).toBe('killed-by-handle');
  });

  test('(d) a read still pending after the wait is not used either', async () => {
    const { child, kills } = fakeChild(5003);
    recordSpawnIdentity(child, { read: () => new Promise(() => {}) });
    const h = harness([row(5003, T0 + 100)]);
    const report = await killChildTreeVerifiedAsync(child, 'verify-command-runner', 'timeout', {
      identityWaitMs: 5,
      deps: h.deps,
    });
    expect(h.executed).toEqual([]);
    expect(kills).toEqual(['SIGKILL']);
    expect(report.targets[0].why).toBe('identity-pending-timeout');
  });

  test('(e) the 1 s boundary: 1.5 s apart is refused, 0.9 s apart is killed', async () => {
    const far = fakeChild(5004);
    await recorded(far.child, T0);
    Object.assign(far.child, { exitCode: 1 });
    const h1 = harness([row(5004, T0 + 1_500)]);
    await killChildTreeVerifiedAsync(far.child, 'verify-command-runner', 't', { deps: h1.deps });
    expect(h1.executed).toEqual([]);
    const near = fakeChild(5005);
    await recorded(near.child, T0);
    const h2 = harness([row(5005, T0 + 900)]);
    await killChildTreeVerifiedAsync(near.child, 'verify-command-runner', 't', { deps: h2.deps });
    expect(h2.executed).toEqual([5005]);
  });

  test('(f) a read that finishes after the child exited records gone: no PID kill', async () => {
    const { child, kills } = fakeChild(5007);
    let release: (r: unknown) => void = () => {};
    const pending = recordSpawnIdentity(child, {
      read: () => new Promise((r) => (release = r as (r: unknown) => void)),
    });
    Object.assign(child, { exitCode: 0 });
    child.emit('exit', 0);
    release({ pid: 5007, birth: msToTicks(T0), exe: 'cmd.exe' });
    await pending;
    const h = harness([row(5007, T0)]);
    const report = await killChildTreeVerifiedAsync(child, 'verify-command-runner', 't', {
      deps: h.deps,
    });
    expect(h.executed).toEqual([]);
    expect(kills).toEqual([]);
    expect(report.targets[0]).toMatchObject({ result: 'gone', why: 'child-gone-before-read' });
  });

  test('(g) the 3001 listener is not killed even when its identity matches', async () => {
    const { child, kills } = fakeChild(5008);
    await recorded(child, T0, 'bun.exe');
    const h = harness([row(5008, T0 + 100, 'bun.exe')], [5008]);
    const report = await killChildTreeVerifiedAsync(child, 'verify-command-runner', 't', {
      deps: h.deps,
    });
    expect(h.executed).toEqual([]);
    expect(kills).toEqual([]);
    expect(report.targets[0]).toMatchObject({ result: 'refused', why: 'protected-backend' });
  });

  // Q3: a real timeout. runCmd spawns cmd.exe (through spawnQuiet and
  // process-priority.ts) running node, which prints its pid and sleeps. The
  // timeout kill must stop both through the shared kill and leave nothing.
  test.skipIf(!WINDOWS)(
    'a real timed-out shell and its grandchild are stopped and audited, nothing left behind',
    async () => {
      const script = 'console.log(process.pid);setTimeout(()=>{},18000)';
      let before: Promise<ProcessRow[]> | undefined;
      let stopped: Promise<void> | undefined;
      const result = await runCmd(`"${process.execPath}" -e "${script}"`, process.cwd(), {
        timeoutMs: 5_000,
        spawn: (command, opts) => {
          const child = spawnQuiet(command, opts);
          before = new Promise((resolve, reject) => {
            child.stdout?.once('data', (data: Buffer) => {
              const pid = Number(data.toString().trim());
              if (!(pid > 0) || !child.pid) {
                reject(new Error('PID を取得できません'));
                return;
              }
              void readTableRetry([pid, child.pid]).then((table) => {
                const root = table.rows.find((row) => row.pid === child.pid);
                const leaf = table.rows.find((row) => row.pid === pid);
                if (
                  !root ||
                  !leaf ||
                  root.pid !== leaf.ppid ||
                  [root, leaf].some((r) => !r.birth || !r.exe || !r.cmd)
                ) {
                  reject(new Error('停止前の親子の身元を確認できません'));
                  return;
                }
                resolve([root, leaf]);
              }, reject);
            });
          });
          void before.catch(() => {});
          return child;
        },
        killTree: (child) => {
          stopped = before?.then(() => killProcessTree(child));
          void stopped?.catch(() => {});
        },
      });
      expect(result.code).toBe(124);
      expect(stopped).toBeDefined();
      const owned = await before!;
      await stopped;
      const auditTargets = () =>
        readdirSync(auditDir)
          .flatMap((f) => readFileSync(join(auditDir, f), 'utf8').trim().split('\n'))
          .filter(Boolean)
          .map((l) => JSON.parse(l) as KillAuditEntry)
          .filter((e) => e.source === 'verify-command-runner')
          .flatMap((e) => e.targets);
      // NOTE: The shared kill stops the deepest process first (kill.cjs), so the cmd.exe root
      // exits on its own once its grandchild dies and is audited as 'gone', not 'killed'.
      // Requiring 'killed' for the root made this test fail on Windows (task 1912). The leaf
      // must still be 'killed': it is the one process that would otherwise survive.
      const killed = (row: ProcessRow) =>
        auditTargets().some(
          (target) =>
            (target.result === 'killed' ||
              (target.result === 'gone' && row.pid === owned[0].pid)) &&
            target.pid === row.pid &&
            target.birth === row.birth &&
            normExe(target.name) === normExe(row.exe),
        );
      for (let i = 0; i < 45 && !owned.every(killed); i++) {
        await new Promise((r) => setTimeout(r, 250));
      }
      expect(owned.every(killed)).toBe(true);
      const after = await readTableRetry(owned.map((row) => row.pid));
      for (const row of owned) {
        const candidates = after.rows.filter((current) => current.pid === row.pid);
        expect(
          candidates.every(
            (current) =>
              current.birth &&
              current.exe &&
              current.cmd &&
              identityMismatch(row, current, true) !== null,
          ),
        ).toBe(true);
      }
    },
    30_000,
  );
});
