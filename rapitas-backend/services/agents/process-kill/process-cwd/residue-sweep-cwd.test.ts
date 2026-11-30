/**
 * process-cwd/residue-sweep-cwd.test
 *
 * Task 1612: an orphan whose only link to the task worktree is its cwd is
 * stopped on all three phase-end paths (normal close, time limit, operator
 * stop), while another phase's processes and the 3001 listener are not. The
 * process table, the cwd read and the kill execution are replaced.
 */
import { describe, expect, test } from 'bun:test';
import { msToTicks } from '../../../../../scripts/process-kill/verified-kill.cjs';
import { scheduleAgentReap } from '../../agent-reap';
import { liveDeps, sweepPhaseResidue, type ResidueSweepDeps } from '../phase-residue-sweep';
import { sweepStoppedWorktrees } from '../stopped-execution-sweep';
import { killVerified, type KillRequest, type ProcessRow } from '../verified-kill';
import { readProcessCwds } from './read-process-cwd';

const WT = 'D:\\work\\app\\.worktrees\\task-1612-a';
const OTHER = 'D:\\work\\app\\.worktrees\\task-1612-b';
const END = Date.parse('2026-11-29T01:00:00Z');
const row = (pid: number, ppid: number, exe = 'node.exe', cmd = 'node x.js'): ProcessRow => ({
  pid,
  ppid,
  birth: msToTicks(END - 60_000),
  exe,
  cmd,
});

const ORPHAN = row(900_101, 900_999);
const ORPHAN_CHILD = row(900_102, ORPHAN.pid);
const OTHER_PHASE = row(900_201, 900_999);
const BACKEND = row(900_301, 900_999, 'bun.exe', 'bun server-entry.ts');
const BACKEND_CHILD = row(900_302, BACKEND.pid, 'git.exe', 'git status');
const AGENT = row(900_401, 900_999, 'claude.exe', 'claude');
const AGENT_CHILD = row(900_402, AGENT.pid);
const CMD_MATCH = row(900_501, 900_999, 'bun.exe', `bun test ${WT}\\x.test.ts`);

function harness(rows: ProcessRow[], overrides: Partial<ResidueSweepDeps> = {}) {
  const table = { rows: [...rows], portOwners: [BACKEND.pid], portOwnersKnown: true };
  const executed: number[] = [];
  const requests: KillRequest[] = [];
  let reads = 0;
  const deps: ResidueSweepDeps = {
    takeRecord: () => [],
    readTable: async () => ({ ...table, rows: [...table.rows] }),
    kill: (request) => {
      requests.push(request);
      return killVerified(request, {
        readTable: async () => ({ ...table, rows: [...table.rows] }),
        execute: async (targets) => {
          executed.push(...targets.map((t) => t.pid));
          table.rows = table.rows.filter((r) => !targets.some((t) => t.pid === r.pid));
          return targets.map((t) => ({ pid: t.pid, result: 'killed' as const }));
        },
        audit: () => null,
        warn: () => {},
      });
    },
    liveAgentPids: () => [AGENT.pid],
    isSelfVerificationActive: () => false,
    now: () => END,
    audit: () => null,
    readCwds: async (pids) => {
      reads++;
      const cwds = new Map(
        table.rows
          .filter((r) => pids.includes(r.pid))
          .map((r) => [
            r.pid,
            { cwd: r.pid === OTHER_PHASE.pid ? OTHER : `${WT}\\rapitas-backend`, birth: r.birth },
          ]),
      );
      return { cwds, unreadable: 0 };
    },
    ...overrides,
  };
  return {
    deps,
    requests,
    executed: () => [...executed].sort(),
    reads: () => reads,
  };
}

const ALL = [ORPHAN, OTHER_PHASE, BACKEND, BACKEND_CHILD, AGENT, AGENT_CHILD];

async function normalClose(deps: ResidueSweepDeps): Promise<void> {
  let fire: () => void = () => {};
  let swept: Promise<unknown> = Promise.resolve();
  scheduleAgentReap(900_001, WT, {
    capture: () => [],
    kill: () => true,
    schedule: (fn) => {
      fire = fn;
    },
    sweepResidue: (workdir, opts) => (swept = sweepPhaseResidue(workdir, opts, deps)),
    now: () => END,
  });
  fire();
  await swept;
}

const stopped = (reason: string) => (deps: ResidueSweepDeps) =>
  sweepStoppedWorktrees([WT], reason, END, (workdir, opts) =>
    sweepPhaseResidue(workdir, opts, deps),
  );

describe('cwd-only orphans on every phase-end path', () => {
  test.each([
    ['phase-complete', normalClose],
    ['timeout', stopped('Phase failed: implementer timed out after 1800s')],
    ['operator-stop', stopped('Cancelled by user')],
  ])('%s stops the orphan only', async (reason, end) => {
    const { deps, requests, executed } = harness(ALL);
    await end(deps);
    expect(executed()).toEqual([ORPHAN.pid]);
    expect(requests[0].source).toBe(`phase-residue:${reason}`);
    expect(requests[0].targets.map((t) => [t.pid, t.spec])).toEqual([[ORPHAN.pid, 'worktree-cwd']]);
  });

  test('descendants of a cwd orphan are stopped with it', async () => {
    const { deps, executed } = harness([ORPHAN, ORPHAN_CHILD]);
    await sweepPhaseResidue(WT, { reason: 'phase-complete' }, deps);
    expect(executed()).toEqual([ORPHAN.pid, ORPHAN_CHILD.pid]);
  });

  test('a second sweep of the same worktree stops nothing more', async () => {
    const { deps, requests } = harness(ALL);
    await sweepPhaseResidue(WT, { reason: 'phase-complete' }, deps);
    expect(await sweepPhaseResidue(WT, { reason: 'operator-stop' }, deps)).toBeNull();
    expect(requests).toHaveLength(1);
  });

  test('while self-verification runs, cwds are not even read', async () => {
    const { deps, requests, reads } = harness(ALL, { isSelfVerificationActive: () => true });
    await sweepPhaseResidue(WT, { reason: 'phase-complete' }, deps);
    expect(requests).toHaveLength(0);
    expect(reads()).toBe(0);
  });

  test('a failed cwd read still stops the command-line match', async () => {
    const { deps, executed } = harness([ORPHAN, CMD_MATCH], {
      readCwds: async () => {
        throw new Error('timed out');
      },
    });
    await sweepPhaseResidue(WT, { reason: 'phase-complete' }, deps);
    expect(executed()).toEqual([CMD_MATCH.pid]);
  });

  test('the live sweep is wired to the real cwd reader', () => {
    expect(liveDeps.readCwds).toBe(readProcessCwds);
  });
});
