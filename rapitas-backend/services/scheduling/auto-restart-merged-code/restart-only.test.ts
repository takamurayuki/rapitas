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
import { createRestartOnly, type RestartOnlyDeps } from './restart-only';

let supervised = true;
let shuttingDown = false;
let exits = 0;
let stamps: number[] = [];
let shuttingDownGate: Promise<void> | null = null;
let exitFails = false;

const deps: RestartOnlyDeps = {
  hasSupervisor: () => supervised,
  isShuttingDown: async () => {
    if (shuttingDownGate) await shuttingDownGate;
    return shuttingDown;
  },
  scheduleExit: async () => {
    if (exitFails) throw new Error('shutdown module failed to load');
    exits += 1;
  },
  stampRestart: (at) => {
    stamps.push(at);
  },
  now: () => 1_700_000_000_000,
};

beforeEach(() => {
  supervised = true;
  shuttingDown = false;
  exits = 0;
  stamps = [];
  shuttingDownGate = null;
  exitFails = false;
});

describe('createRestartOnly', () => {
  test('schedules the exit-75 restart and stamps the shared restart floor', async () => {
    const restart = createRestartOnly(deps);
    expect(await restart()).toEqual({ restarting: true, reason: 'restarting' });
    expect(exits).toBe(1);
    expect(stamps).toEqual([1_700_000_000_000]);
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
    let release = () => {};
    shuttingDownGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const restart = createRestartOnly(deps);
    const first = restart();
    const second = restart();
    release();
    const results = await Promise.all([first, second]);
    expect(results.map((r) => r.reason).sort()).toEqual(['already-restarting', 'restarting']);
    expect(results.every((r) => r.restarting)).toBe(true);
    expect(exits).toBe(1);
  });

  // A request whose exit was never scheduled must not make every later one
  // answer "already restarting" while the process stays up.
  test('lets a later request try again when scheduling the exit failed', async () => {
    exitFails = true;
    const restart = createRestartOnly(deps);
    await expect(restart()).rejects.toThrow('shutdown module failed to load');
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
describe('restart-only.ts', () => {
  test('does not reach for git', async () => {
    const source = await Bun.file(join(import.meta.dir, 'restart-only.ts')).text();
    expect(source).not.toContain('./git-io');
    expect(source).not.toMatch(/fastForward|fetchAndCountAhead|isWorkingTreeClean/);
  });
});
