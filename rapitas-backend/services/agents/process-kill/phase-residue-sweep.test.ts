/**
 * phase-residue-sweep.test
 *
 * Task 1575 (2026-11-28): a verifier's full test run left bun processes
 * behind. Whatever way a phase ends — normal close, time limit, operator
 * stop — processes left for its worktree are stopped after an identity check,
 * and unrelated processes, live agents, self-verification and anything born
 * after the phase ended are left alone. All side effects are injected.
 */
import { describe, expect, test } from 'bun:test';
import { msToTicks, type KillAuditEntry } from '../../../../scripts/process-kill/verified-kill.cjs';
import { sweepPhaseResidue, type ResidueSweepDeps } from './phase-residue-sweep';
import {
  phaseEndReasonFor,
  readStoppedWorktrees,
  sweepStoppedWorktrees,
} from './stopped-execution-sweep';
import { killVerified, type KillRequest, type ProcessRow } from './verified-kill';
import type { TrackedProcess } from '../descendant-tracker';

const WT = 'D:\\work\\app\\.worktrees\\task-1575-7e894340';
const END = Date.parse('2026-11-28T01:00:00Z');
const born = (offsetMs: number) => msToTicks(END + offsetMs);
const row = (
  pid: number,
  ppid: number,
  cmd: string,
  offsetMs = -60_000,
  exe = 'bun.exe',
): ProcessRow => ({
  pid,
  ppid,
  birth: born(offsetMs),
  exe,
  cmd,
});

function harness(
  rows: ProcessRow[],
  opts: Partial<ResidueSweepDeps> & { recorded?: TrackedProcess[] } = {},
) {
  const requests: KillRequest[] = [];
  const deps: ResidueSweepDeps = {
    takeRecord: () => opts.recorded ?? [],
    readTable: async () => ({ rows, portOwners: [] }),
    kill: async (req) => {
      requests.push(req);
      return { killed: req.targets.map((t) => t.pid), targets: [] };
    },
    liveAgentPids: () => [],
    isSelfVerificationActive: () => false,
    now: () => END,
    audit: () => null,
    ...opts,
  };
  return {
    deps,
    requests,
    pids: () => requests.flatMap((r) => r.targets.map((t) => t.pid)).sort(),
  };
}

describe('sweepPhaseResidue', () => {
  test('stops a leftover process whose command line names the worktree, with its descendants', async () => {
    const { deps, requests, pids } = harness([
      row(100, 1, `bun test ${WT}\\rapitas-backend\\x.test.ts`),
      row(101, 100, 'bun test worker', -50_000),
      row(200, 1, 'C:\\Windows\\explorer.exe', -600_000, 'explorer.exe'),
    ]);
    await sweepPhaseResidue(WT, { reason: 'phase-complete' }, deps);
    expect(pids()).toEqual([100, 101]);
    expect(requests[0].source).toBe('phase-residue:phase-complete');
    expect(requests[0].targets.every((t) => typeof t.birth === 'string')).toBe(true);
  });

  test('stops recorded descendants that do not name the worktree (relative bun test) when the birth matches', async () => {
    const r = row(300, 9999, 'bun test x.test.ts');
    const { deps, pids } = harness([r, row(301, 9999, 'bun test y.test.ts')], {
      recorded: [
        { ...r, ppid: 50 },
        // PID 301 was recorded with a different birth: reused, not ours.
        { ...r, pid: 301, birth: born(-999_999), cmd: 'bun test y.test.ts' },
      ],
    });
    await sweepPhaseResidue(WT, { reason: 'timeout' }, deps);
    expect(pids()).toEqual([300]);
  });

  test('live agents and their children are spared', async () => {
    const { deps, requests } = harness(
      [row(400, 1, `codex exec --cd ${WT}`), row(401, 400, `bun test ${WT}\\a.test.ts`)],
      { liveAgentPids: () => [400] },
    );
    await sweepPhaseResidue(WT, { reason: 'operator-stop' }, deps);
    expect(requests).toHaveLength(0);
  });

  test('while self-verification runs, command-line matches are left alone', async () => {
    const { deps, requests } = harness([row(500, 1, `bun x tsc -p ${WT}`)], {
      isSelfVerificationActive: () => true,
    });
    await sweepPhaseResidue(WT, { reason: 'phase-complete' }, deps);
    expect(requests).toHaveLength(0);
  });

  test('processes born after the phase ended belong to the next phase', async () => {
    const { deps, requests } = harness([row(600, 1, `bun test ${WT}\\a`, +5_000)]);
    await sweepPhaseResidue(WT, { reason: 'phase-complete', phaseEndedAt: END }, deps);
    expect(requests).toHaveLength(0);
  });

  test('descendant traversal does not cross a recorded PID whose identity changed', async () => {
    const root = row(610, 1, `bun test ${WT}`, -1000);
    const reused = row(611, root.pid, `node ${WT}\\different`, -500);
    const unrelated = row(612, reused.pid, 'node another-agent', -100);
    const { deps, pids } = harness([root, reused, unrelated], {
      recorded: [{ ...reused, birth: born(-750), exe: 'node.exe' }],
    });
    await sweepPhaseResidue(WT, { reason: 'phase-complete', phaseEndedAt: END }, deps);
    expect(pids()).toEqual([root.pid]);
  });

  test.each(['explorer.exe', 'bun.exe'])(
    'a protected %s cannot confer worktree ownership on unrelated children',
    async (exe) => {
      const root = row(614, 1, `${exe} ${WT}`, -1000, exe);
      const child = row(615, root.pid, 'node another-agent', -100);
      const table = {
        rows: [root, child],
        portOwners: exe === 'bun.exe' ? [root.pid] : [],
        portOwnersKnown: true,
      };
      const { deps, pids } = harness(table.rows, { readTable: async () => table });
      await sweepPhaseResidue(WT, { reason: 'phase-complete' }, deps);
      expect(pids()).toEqual([root.pid]);
    },
  );

  test('uses the inclusive cutoff for descendants and does not count a reused PID as remaining', async () => {
    const root = row(620, 1, `bun test ${WT}`, -1000);
    const atCutoff = row(621, root.pid, 'bun worker', 0);
    const afterCutoff = row(622, root.pid, 'bun worker', 1);
    const audits: KillAuditEntry[] = [];
    let reads = 0;
    const { deps, pids } = harness([], {
      readTable: async () => ({
        rows:
          ++reads === 1
            ? [root, atCutoff, afterCutoff]
            : [{ ...root, birth: born(1) }, atCutoff, afterCutoff],
        portOwners: [],
      }),
      audit: (entry) => (audits.push(entry), null),
    });
    await sweepPhaseResidue(WT, { reason: 'phase-complete', phaseEndedAt: END }, deps);
    expect(pids()).toEqual([root.pid, atCutoff.pid]);
    expect(audits.flatMap((entry) => entry.targets)).toEqual([
      expect.objectContaining({ pid: atCutoff.pid, result: 'unresolved', why: 'still-running' }),
    ]);
  });

  test('a failed recheck records an unresolved result', async () => {
    const target = row(630, 1, `bun test ${WT}`);
    const audits: KillAuditEntry[] = [];
    let reads = 0;
    const { deps } = harness([], {
      readTable: async () => {
        if (reads++) throw new Error('recheck timed out');
        return { rows: [target], portOwners: [] };
      },
      audit: (entry) => (audits.push(entry), null),
    });
    await sweepPhaseResidue(WT, { reason: 'phase-complete' }, deps);
    expect(audits[0].targets).toEqual([
      expect.objectContaining({
        spec: 'recheck',
        result: 'unresolved',
        why: expect.stringContaining('table-unavailable'),
      }),
    ]);
  });

  test('outside a task worktree nothing is read or stopped', async () => {
    let read = false;
    const { deps } = harness([], {
      readTable: async () => {
        read = true;
        return { rows: [], portOwners: [] };
      },
    });
    expect(await sweepPhaseResidue('D:\\work\\app', { reason: 'phase-complete' }, deps)).toBeNull();
    expect(read).toBe(false);
  });

  test('an unreadable process table stops nothing', async () => {
    const { deps, requests } = harness([], {
      readTable: async () => {
        throw new Error('timeout');
      },
    });
    expect(await sweepPhaseResidue(WT, { reason: 'timeout' }, deps)).toBeNull();
    expect(requests).toHaveLength(0);
  });
});

describe('stopped executions (time limit and operator stop)', () => {
  test('the time-limit path and the operator path are told apart', () => {
    expect(phaseEndReasonFor('Phase failed: implementer timed out after 1800s')).toBe('timeout');
    expect(phaseEndReasonFor('Cancelled by user')).toBe('operator-stop');
    expect(phaseEndReasonFor('Auto-run stopped')).toBe('operator-stop');
  });

  test('each stopped worktree is swept once with the classified reason', async () => {
    const calls: Array<[string, string]> = [];
    await sweepStoppedWorktrees([WT, `${WT}-b`], 'Phase failed: timeout', END, async (wd, o) => {
      calls.push([wd, o.reason]);
      expect(o.phaseEndedAt).toBe(END);
    });
    expect(calls).toEqual([
      [WT, 'timeout'],
      [`${WT}-b`, 'timeout'],
    ]);
  });

  test('a failing sweep never fails the stop', async () => {
    await expect(
      sweepStoppedWorktrees([WT], 'Cancelled', END, async () => {
        throw new Error('boom');
      }),
    ).resolves.toBeUndefined();
  });

  test('(i) a backend on 3001 that names the worktree is never stopped by the sweep', async () => {
    const executed: number[] = [];
    const backend = row(300, 1, `bun server-entry.ts ${WT}\\rapitas-backend`);
    const leftover = row(301, 1, `bun test ${WT}\\x.test.ts`);
    const table = { rows: [backend, leftover], portOwners: [300], portOwnersKnown: true };
    const { deps } = harness(table.rows, {
      readTable: async () => table,
      kill: (req) =>
        killVerified(req, {
          readTable: async () => table,
          execute: async (targets) => {
            executed.push(...targets.map((t) => t.pid));
            return targets.map((t) => ({ pid: t.pid, result: 'killed' as const }));
          },
          audit: () => null,
          warn: () => {},
        }),
    });
    const report = await sweepPhaseResidue(WT, { reason: 'phase-complete' }, deps);
    expect(executed).toEqual([301]);
    expect(report?.targets.find((t) => t.pid === 300)).toMatchObject({
      result: 'refused',
      why: 'protected-backend',
    });
  });

  test('worktrees come from the stopped executions’ sessions, deduplicated', async () => {
    const db = {
      agentSession: {
        findMany: async () => [{ worktreePath: WT }, { worktreePath: WT }, { worktreePath: null }],
      },
    };
    expect(await readStoppedWorktrees(db, [1, 2])).toEqual([WT]);
    expect(await readStoppedWorktrees({}, [1])).toEqual([]);
    expect(await readStoppedWorktrees(db, [])).toEqual([]);
  });
});
