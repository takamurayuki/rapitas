/**
 * restart-only.test
 *
 * Restarting on request without pulling. What matters: the request exits with
 * 75 only when something will relaunch the process, it never reaches for git,
 * and a second request while the first is still going down neither schedules
 * a second shutdown nor reads as a failure.
 */
import { describe, expect, test, beforeEach } from 'bun:test';
import { join } from 'node:path';
import {
  anyShutdownPending,
  createRestartOnly,
  type PreparedRestart,
  type RestartOnlyDeps,
} from './restart-only';
import {
  reserveShutdown,
  resetShutdownReservationForTests,
} from '../../system/shutdown-reservation';

let supervised = true;
let shuttingDown = false;
let exits = 0;
let stamps: number[] = [];
let prepareGate: Promise<void> | null = null;
let prepareFails = false;
let exitFails = false;
let markFails = false;
let calls: string[] = [];

/** Prepared check and exit as the mounted handler builds them, minus the orchestrator. */
function prepared(inShutdown: () => boolean = () => shuttingDown): PreparedRestart {
  return {
    isShuttingDown: () => anyShutdownPending(inShutdown),
    scheduleExit: () => {
      if (exitFails) throw new Error('shutdown could not be scheduled');
      exits += 1;
      calls.push('exit');
    },
  };
}

const deps: RestartOnlyDeps = {
  hasSupervisor: () => supervised,
  prepare: async () => {
    if (prepareGate) await prepareGate;
    if (prepareFails) throw new Error('shutdown module failed to load');
    return prepared();
  },
  stampRestart: (at) => {
    stamps.push(at);
    calls.push('stamp');
  },
  markSkipPull: (at) => {
    if (markFails) throw new Error('EACCES: marker not writable');
    calls.push(`mark:${at}`);
  },
  unmarkSkipPull: () => {
    calls.push('unmark');
  },
  now: () => 1_700_000_000_000,
};

beforeEach(() => {
  supervised = true;
  shuttingDown = false;
  exits = 0;
  stamps = [];
  prepareGate = null;
  prepareFails = false;
  exitFails = false;
  markFails = false;
  calls = [];
  resetShutdownReservationForTests();
});

/** A promise plus the function that settles it, for holding a step open. */
function gate(): { promise: Promise<void>; release: () => void } {
  let release = () => {};
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

describe('createRestartOnly', () => {
  test('schedules the exit-75 restart and stamps the shared restart floor', async () => {
    const restart = createRestartOnly(deps);
    expect(await restart()).toEqual({ restarting: true, reason: 'restarting' });
    expect(exits).toBe(1);
    expect(stamps).toEqual([1_700_000_000_000]);
  });

  // dev.js pulls on every exit-75 restart unless this marker is there, so it
  // has to exist before the exit is scheduled.
  test('leaves the skip-pull marker for dev.js before scheduling the exit', async () => {
    const restart = createRestartOnly(deps);
    await restart();
    expect(calls).toEqual(['mark:1700000000000', 'stamp', 'exit']);
  });

  // Exiting anyway would turn "restart only" into a restart that pulls.
  test('fails without exiting when the marker cannot be written', async () => {
    markFails = true;
    const restart = createRestartOnly(deps);
    await expect(restart()).rejects.toThrow('marker not writable');
    expect(exits).toBe(0);
    expect(stamps).toEqual([]);
    markFails = false;
    expect(await restart()).toEqual({ restarting: true, reason: 'restarting' });
    expect(exits).toBe(1);
  });

  // A marker left behind would make a later, unrelated exit-75 skip its pull.
  test('removes the marker when scheduling the exit fails', async () => {
    exitFails = true;
    const restart = createRestartOnly(deps);
    await expect(restart()).rejects.toThrow('shutdown could not be scheduled');
    expect(calls).toEqual(['mark:1700000000000', 'stamp', 'unmark']);
  });

  // The loading comes first, so a module that fails to load leaves nothing.
  test('leaves no marker and no stamp when the shutdown modules fail to load', async () => {
    prepareFails = true;
    const restart = createRestartOnly(deps);
    await expect(restart()).rejects.toThrow('shutdown module failed to load');
    expect(calls).toEqual([]);
    expect(exits).toBe(0);
  });

  // Exiting with nothing to relaunch the process stops the backend for good.
  test('refuses when nothing would relaunch the process', async () => {
    supervised = false;
    const restart = createRestartOnly(deps);
    expect(await restart()).toEqual({ restarting: false, reason: 'no-restart-supervisor' });
    expect(exits).toBe(0);
    expect(stamps).toEqual([]);
  });

  // Another path (a /shutdown, an automatic restart) already owns the exit,
  // and it may not come back; saying "restarting" would be a guess.
  test('refuses while another shutdown is under way', async () => {
    shuttingDown = true;
    const restart = createRestartOnly(deps);
    expect(await restart()).toEqual({ restarting: false, reason: 'shutting-down' });
    expect(exits).toBe(0);
    expect(calls).toEqual([]);
  });

  // The 300ms between scheduleShutdownSequence and the orchestrator noticing:
  // a /shutdown (exit 0) reserved in that window must still win.
  test('refuses when another path has only reserved the shutdown so far', async () => {
    reserveShutdown('[shutdown]', 0);
    const restart = createRestartOnly(deps);
    expect(await restart()).toEqual({ restarting: false, reason: 'shutting-down' });
    expect(exits).toBe(0);
    expect(calls).toEqual([]);
  });

  // A /shutdown (exit 0) reserved while the attempt is still awaiting its
  // checks must win; the final check has to see it.
  test('refuses when another path reserves the shutdown while the checks are pending', async () => {
    const held = gate();
    prepareGate = held.promise;
    const restart = createRestartOnly(deps);
    const pending = restart();
    reserveShutdown('[shutdown]', 0);
    held.release();
    expect(await pending).toEqual({ restarting: false, reason: 'shutting-down' });
    expect(exits).toBe(0);
    expect(calls).toEqual([]);
  });

  test('answers a repeated request as already restarting, without a second exit', async () => {
    const restart = createRestartOnly(deps);
    await restart();
    // By now the first request's own shutdown would report isShuttingDown.
    shuttingDown = true;
    expect(await restart()).toEqual({ restarting: true, reason: 'already-restarting' });
    expect(exits).toBe(1);
    expect(stamps).toHaveLength(1);
  });

  // Both requests pass the first check before either has finished awaiting the
  // shutdown state; only one of them may schedule the exit.
  test('schedules one exit for two requests that overlap', async () => {
    const held = gate();
    prepareGate = held.promise;
    const restart = createRestartOnly(deps);
    const first = restart();
    const second = restart();
    held.release();
    const results = await Promise.all([first, second]);
    expect(results.map((r) => r.reason).sort()).toEqual(['already-restarting', 'restarting']);
    expect(results.every((r) => r.restarting)).toBe(true);
    expect(exits).toBe(1);
  });

  // The second request must not be told "already restarting" before the first
  // has actually scheduled the exit.
  test('an overlapping request shares the failure of the one in flight', async () => {
    const held = gate();
    prepareGate = held.promise;
    prepareFails = true;
    const restart = createRestartOnly(deps);
    const first = restart();
    const second = restart();
    held.release();
    // allSettled: awaiting one at a time would leave the other's rejection unhandled.
    const [a, b] = await Promise.allSettled([first, second]);
    for (const outcome of [a, b]) {
      expect(outcome.status).toBe('rejected');
      if (outcome.status === 'rejected') {
        expect(String(outcome.reason)).toContain('shutdown module failed to load');
      }
    }
    expect(exits).toBe(0);
  });

  test('an overlapping request shares a refusal of the one in flight', async () => {
    const held = gate();
    prepareGate = held.promise;
    shuttingDown = true;
    const restart = createRestartOnly(deps);
    const first = restart();
    const second = restart();
    held.release();
    expect(await first).toEqual({ restarting: false, reason: 'shutting-down' });
    expect(await second).toEqual({ restarting: false, reason: 'shutting-down' });
  });

  // A request whose exit was never scheduled must not make every later one
  // answer "already restarting" while the process stays up.
  test('lets a later request try again when scheduling the exit failed', async () => {
    exitFails = true;
    const restart = createRestartOnly(deps);
    await expect(restart()).rejects.toThrow('shutdown could not be scheduled');
    exitFails = false;
    expect(await restart()).toEqual({ restarting: true, reason: 'restarting' });
    expect(exits).toBe(1);
  });

  test('keeps a refusal from blocking a later request', async () => {
    supervised = false;
    const restart = createRestartOnly(deps);
    await restart();
    supervised = true;
    expect(await restart()).toEqual({ restarting: true, reason: 'restarting' });
    expect(exits).toBe(1);
  });
});

// The point of this path is that it does not pull: no fetch, no tree check, no
// fast-forward. Pinned on the source so a later "helpful" addition shows up.
describe('anyShutdownPending', () => {
  test('is false when nothing is reserved or running', () => {
    expect(anyShutdownPending(() => false)).toBe(false);
  });

  test('is true once the orchestrator is shutting down', () => {
    expect(anyShutdownPending(() => true)).toBe(true);
  });

  // The reservation alone answers; the orchestrator need not be loaded.
  test('is true as soon as a shutdown is reserved', () => {
    reserveShutdown('[shutdown]', 0);
    let asked = false;
    expect(
      anyShutdownPending(() => {
        asked = true;
        return false;
      }),
    ).toBe(true);
    expect(asked).toBe(false);
  });
});

describe('restart-only.ts', () => {
  test('does not reach for git', async () => {
    const source = await Bun.file(join(import.meta.dir, 'restart-only.ts')).text();
    expect(source).not.toContain('./git-io');
    expect(source).not.toMatch(/fastForward|fetchAndCountAhead|isWorkingTreeClean/);
  });

  // The process-wide handler is not built in these tests (it would load the
  // orchestrator), so its wiring to the reservation and the marker is pinned.
  test('wires the mounted handler to the reservation and the skip-pull marker', async () => {
    const source = await Bun.file(join(import.meta.dir, 'restart-only.ts')).text();
    const mounted = source.slice(source.indexOf('export const restartOnly'));
    expect(mounted).toContain('prepare: prepareProcessRestart');
    expect(mounted).toContain('markSkipPull: writeSkipPullMarker');
    expect(mounted).toContain('unmarkSkipPull: clearSkipPullMarker');
    const prepare = source.slice(
      source.indexOf('async function prepareProcessRestart'),
      source.indexOf('export const restartOnly'),
    );
    expect(prepare).toContain('anyShutdownPending(() => orchestrator.isInShutdown())');
    expect(prepare).toContain("scheduleShutdownSequence('[restart-only]', 75)");
  });

  // The final check, the marker and the reservation must run back to back:
  // an await anywhere after the loading reopens the window a /shutdown can
  // reserve in after the check has passed.
  test('awaits nothing after loading what the attempt needs', async () => {
    const source = await Bun.file(join(import.meta.dir, 'restart-only.ts')).text();
    const start = source.indexOf('const prepared = await deps.prepare();');
    expect(start).toBeGreaterThan(-1);
    const rest = source.slice(start + 'const prepared = await deps.prepare();'.length);
    const body = rest.slice(0, rest.indexOf('\n  }\n'));
    const code = body
      .split('\n')
      .filter((line) => !line.trim().startsWith('//'))
      .join('\n');
    expect(code).toContain('prepared.isShuttingDown()');
    expect(code).toContain('prepared.scheduleExit()');
    expect(code).not.toMatch(/\bawait\b/);
  });
});
