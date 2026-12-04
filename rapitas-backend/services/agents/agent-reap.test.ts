/**
 * agent-reap.test
 *
 * 2026-11-22 (trendline task 1520): verifiers started the app with start.bat /
 * Start-Process, which detaches it from the agent's tree. The post-exit reap
 * only knew the agent's descendants, so server.exe / worker.exe stayed up
 * holding port 8090 and every next verification failed with "port in use".
 * The reap now also sweeps processes whose command line names the task
 * worktree, through killProcessTreeSafely's existing guarded workdir match.
 */
import { describe, expect, test } from 'bun:test';
import { scheduleAgentReap, type ReapDeps } from './agent-reap';
import type { ProcessIdentity } from './process-kill/verified-kill';

const KNOWN: ProcessIdentity[] = [
  { pid: 11, birth: '639000000000000010' },
  { pid: 12, birth: '639000000000000020' },
];
const pidsOf = (targets: Iterable<ProcessIdentity> | undefined) =>
  [...(targets ?? [])].map((t) => t.pid);

function deps() {
  const kills: Array<{
    pid: number;
    opts: { workdir?: string; knownTargets?: Iterable<ProcessIdentity> };
  }> = [];
  let fire: (() => void) | null = null;
  const d: ReapDeps = {
    capture: () => KNOWN,
    kill: (pid, opts) => {
      kills.push({ pid, opts });
      return true;
    },
    schedule: (fn) => {
      fire = fn;
    },
  };
  return { d, kills, run: () => fire?.() };
}

describe('scheduleAgentReap', () => {
  test('sweeps the task worktree when the agent ran inside one', () => {
    const { d, kills, run } = deps();
    scheduleAgentReap(4321, 'C:\\Projects\\trendline\\.worktrees\\task-1520-55fd12ec', d);
    run();
    expect(kills).toHaveLength(1);
    expect(kills[0].pid).toBe(4321);
    expect(kills[0].opts.workdir).toBeUndefined();
    expect(pidsOf(kills[0].opts.knownTargets)).toEqual([11, 12]);
  });

  test('never sweeps by path outside a task worktree (e.g. a primary checkout)', () => {
    const { d, kills, run } = deps();
    scheduleAgentReap(4321, 'C:\\Projects\\trendline', d);
    run();
    expect(kills[0].opts.workdir).toBeUndefined();
  });

  test('captures descendants before the delay, while parent links are live', () => {
    const order: string[] = [];
    const { d } = deps();
    d.now = () => {
      order.push('time');
      return 1234;
    };
    d.capture = (_pid, path) => {
      expect(path).toBeUndefined();
      order.push('capture');
      return [];
    };
    d.schedule = () => {
      order.push('schedule');
    };
    scheduleAgentReap(1, 'C:\\x\\.worktrees\\task-1-a', d);
    expect(order).toEqual(['time', 'capture', 'schedule']);
  });
});

// Task 1582: the gate's lint/test processes run with the worktree in their
// command line. Sweeping by path while self-verification runs would kill them
// and record a failed check, so the sweep is skipped (own tree only) then.
describe('scheduleAgentReap — self-verification in the worktree (task 1582)', () => {
  const WT = 'C:\\Projects\\rapitas\\.worktrees\\task-1582-3d992549';

  test('while self-verification runs, only the agent tree is reaped (no worktree sweep)', () => {
    const { d, kills, run } = deps();
    scheduleAgentReap(4321, WT, d);
    run();
    expect(kills).toHaveLength(1);
    expect(kills[0].opts.workdir).toBeUndefined();
    expect(pidsOf(kills[0].opts.knownTargets)).toEqual([11, 12]);
  });

  test('with no self-verification running, the worktree is swept as before', () => {
    const { d, kills, run } = deps();
    scheduleAgentReap(4321, WT, d);
    run();
    expect(kills[0].opts.workdir).toBeUndefined();
  });

  test('the check happens when the reap fires, not when it is scheduled', () => {
    const { d, kills, run } = deps();
    scheduleAgentReap(4321, WT, d);
    run();
    expect(kills[0].opts.workdir).toBeUndefined();
  });
});

// Task 1575: after the reap, the phase-end residue sweep makes sure nothing
// the phase started is left in the worktree.
describe('scheduleAgentReap — phase-end residue sweep (task 1575)', () => {
  const WT = 'D:/work/app/.worktrees/task-1575-7e894340';

  test('a normal close sweeps the worktree residue with the close time', async () => {
    const { d, run } = deps();
    const sweeps: Array<{ wd: string; reason: string; at: number }> = [];
    d.now = () => 1234;
    d.sweepResidue = async (wd, o) => {
      sweeps.push({ wd, reason: o.reason, at: o.phaseEndedAt });
    };
    scheduleAgentReap(4321, WT, d);
    run();
    expect(sweeps).toEqual([{ wd: WT, reason: 'phase-complete', at: 1234 }]);
  });

  test('no residue sweep outside a task worktree', () => {
    const { d, run } = deps();
    let called = false;
    d.sweepResidue = async () => {
      called = true;
    };
    scheduleAgentReap(4321, 'D:/work/app', d);
    run();
    expect(called).toBe(false);
  });
});
