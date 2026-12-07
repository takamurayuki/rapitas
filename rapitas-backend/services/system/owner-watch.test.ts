/**
 * owner-watch.test
 *
 * Task 1575 (2026-11-27): dev.js was force-killed with its terminal and the
 * backend kept running with no owner. Launched with RAPITAS_DEV_OWNER, the
 * backend now shuts down and cleans up its descendants when dev.js is gone or
 * its PID was reused; without it the old direct-parent watch runs unchanged.
 * All side effects are injected; nothing is killed.
 */
import { describe, expect, test } from 'bun:test';
import {
  killRememberedDescendants,
  startOwnerOrParentWatch,
  type OwnerWatchDeps,
} from './owner-watch';
import type { KillRequest, ProcessRow } from '../../../scripts/process-kill/verified-kill.cjs';

const OWNER_BIRTH = '639314700000000000';
const me = process.pid;
const row = (pid: number, ppid: number, birth: string, exe = 'bun.exe'): ProcessRow => ({
  pid,
  ppid,
  birth,
  exe,
  cmd: exe,
});

function harness(opts: {
  identities: Array<{ birth: string; exe?: string } | null | Error>;
  tableBefore?: ProcessRow[];
  tableAfter?: ProcessRow[];
  portOwnersBefore?: number[];
  portOwnersAfter?: number[];
  portLookupFailed?: boolean;
  parentAlive?: boolean;
}) {
  const ticks: Array<() => void> = [];
  const exitHooks: Array<() => void> = [];
  const kills: KillRequest[] = [];
  const shutdowns: string[] = [];
  const order: string[] = [];
  const unresolved: string[] = [];
  const deps: OwnerWatchDeps = {
    readIdentity: async () => {
      const next = opts.identities.shift();
      if (next instanceof Error) throw next;
      return next ?? null;
    },
    readTable: async () => {
      order.push('table-before-shutdown');
      return {
        rows: opts.tableBefore ?? [],
        portOwners: opts.portOwnersBefore ?? [],
        portOwnersKnown: !opts.portLookupFailed,
      };
    },
    readTableSync: () => ({
      rows: opts.tableAfter ?? [],
      portOwners: opts.portOwnersAfter ?? [],
      portOwnersKnown: true,
    }),
    auditUnavailable: () => unresolved.push('port-owners-unavailable'),
    killSync: (req) => {
      kills.push(req);
      return { killed: req.targets.map((t) => t.pid), targets: [] };
    },
    schedule: (fn) => {
      ticks.push(fn);
      return () => {};
    },
    onExit: (fn) => exitHooks.push(fn),
    parentAlive: () => opts.parentAlive ?? true,
  };
  const run = (env: Record<string, string | undefined>, ppid = 1234) =>
    startOwnerOrParentWatch(
      {
        env,
        ppid,
        skipParentWatch: false,
        isShuttingDown: () => shutdowns.length > 0,
        shutdown: async (reason) => {
          order.push('shutdown');
          shutdowns.push(reason);
        },
      },
      deps,
    );
  const flush = async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };
  const tick = async () => {
    ticks[0]();
    await flush();
    await flush();
  };
  return { run, tick, kills, shutdowns, exitHooks, order, unresolved };
}

describe('owner watch (dev.js launch)', () => {
  test('入口の待受照会に失敗したら正常終了も強制停止も開始しない', async () => {
    const h = harness({ identities: [null, null], portLookupFailed: true });
    h.run({ RAPITAS_DEV_OWNER: `38140:${OWNER_BIRTH}:node.exe` });
    await h.tick();
    await h.tick();
    expect(h.shutdowns).toEqual([]);
    expect(h.exitHooks).toEqual([]);
    expect(h.kills).toEqual([]);
    expect(h.unresolved).toEqual(['port-owners-unavailable']);
  });

  test('終了フックは新たに 3001 を確保した子孫を停止要求から外す', async () => {
    const table = [row(me, 1, '100'), row(502, me, '101'), row(503, me, '102')];
    const h = harness({
      identities: [null, null],
      tableBefore: table,
      tableAfter: table,
      portOwnersAfter: [502],
    });
    h.run({ RAPITAS_DEV_OWNER: `38140:${OWNER_BIRTH}:node.exe` });
    await h.tick();
    await h.tick();
    h.exitHooks[0]();
    expect(h.kills.map((r) => r.targets.map((t) => t.pid))).toEqual([[503]]);
    expect(h.kills[0].requirePortOwners).toBe(true);
  });
  test('the owner token is taken from the environment so children do not inherit it', () => {
    const h = harness({ identities: [] });
    const env: Record<string, string | undefined> = {
      RAPITAS_DEV_OWNER: `38140:${OWNER_BIRTH}:node.exe`,
    };
    const watch = h.run(env);
    expect(watch.mode).toBe('owner');
    expect(watch.owner).toEqual({ pid: 38140, birth: OWNER_BIRTH, exe: 'node.exe' });
    expect('RAPITAS_DEV_OWNER' in env).toBe(false);
  });

  test('dev.js gone twice in a row: shutdown, then the exit hook kills the descendants', async () => {
    const h = harness({
      identities: [null, null],
      // worker (500) → claude (501) → bun test (502), all under this backend
      tableBefore: [
        row(me, 1, '639314700000000010'),
        row(500, me, '639314700000000020'),
        row(501, 500, '639314700000000030'),
        row(502, 501, '639314700000000040'),
      ],
      // After the worker stopped: 501 and 502 lost their parent link.
      tableAfter: [row(me, 1, '639314700000000010'), row(502, 501, '639314700000000040')],
    });
    h.run({ RAPITAS_DEV_OWNER: `38140:${OWNER_BIRTH}:node.exe` });
    await h.tick();
    expect(h.shutdowns).toEqual([]);
    await h.tick();
    expect(h.shutdowns).toEqual(['owner-exit']);
    // The descendants were listed before the shutdown stopped the worker.
    expect(h.order).toEqual(['table-before-shutdown', 'shutdown']);
    expect(h.exitHooks).toHaveLength(1);
    h.exitHooks[0]();
    expect(h.kills).toHaveLength(1);
    const killed = h.kills[0].targets.map((t) => t.pid).sort();
    expect(killed).toEqual([500, 501, 502]);
    expect(h.kills[0].targets.find((t) => t.pid === 502)?.birth).toBe('639314700000000040');
    expect(h.kills[0].source).toBe('backend:owner-exit');
  });

  test('the owner PID reused by another process counts as gone', async () => {
    const reused = { birth: '639314799999999990', exe: 'node.exe' };
    const h = harness({ identities: [reused, reused] });
    h.run({ RAPITAS_DEV_OWNER: `38140:${OWNER_BIRTH}:node.exe` });
    await h.tick();
    await h.tick();
    expect(h.shutdowns).toEqual(['owner-exit']);
  });

  test('the owner PID held by another executable with the same birth counts as gone', async () => {
    const other = { birth: OWNER_BIRTH, exe: 'explorer.exe' };
    const h = harness({ identities: [other, other] });
    h.run({ RAPITAS_DEV_OWNER: `38140:${OWNER_BIRTH}:node.exe` });
    await h.tick();
    await h.tick();
    expect(h.shutdowns).toEqual(['owner-exit']);
  });

  test('a live owner and read failures never shut the backend down', async () => {
    const h = harness({
      identities: [
        { birth: OWNER_BIRTH, exe: 'node.exe' },
        new Error('timeout'),
        null,
        new Error('t'),
        { birth: OWNER_BIRTH, exe: 'node.exe' },
      ],
    });
    h.run({ RAPITAS_DEV_OWNER: `38140:${OWNER_BIRTH}:node.exe` });
    for (let i = 0; i < 5; i++) await h.tick();
    expect(h.shutdowns).toEqual([]);
  });

  test('a live owner is not re-read from the process table on every tick', async () => {
    const live = { birth: OWNER_BIRTH, exe: 'node.exe' };
    const identities = [live, live, live, live, live, live];
    const h = harness({ identities, parentAlive: true });
    h.run({ RAPITAS_DEV_OWNER: `38140:${OWNER_BIRTH}:node.exe` });
    for (let i = 0; i < 6; i++) await h.tick();
    // One confirming read; the other five ticks only asked the OS (no PowerShell).
    expect(identities.length).toBe(5);
    expect(h.shutdowns).toEqual([]);
  });

  test('an owner the OS reports gone shuts down without reading the table', async () => {
    const identities = [{ birth: OWNER_BIRTH, exe: 'node.exe' }];
    const h = harness({ identities, parentAlive: false, tableBefore: [], tableAfter: [] });
    h.run({ RAPITAS_DEV_OWNER: `38140:${OWNER_BIRTH}:node.exe` });
    await h.tick();
    await h.tick();
    expect(identities.length).toBe(1);
    expect(h.shutdowns.length).toBe(1);
  });
});

describe('no owner (hand-started bun)', () => {
  test('without the token the owner watch does not run; the parent watch does', async () => {
    const h = harness({ identities: [null, null], parentAlive: true });
    const watch = h.run({});
    expect(watch.mode).toBe('parent');
    await h.tick();
    await h.tick();
    expect(h.shutdowns).toEqual([]);
  });

  test('a malformed token is treated as no owner', () => {
    const h = harness({ identities: [] });
    expect(h.run({ RAPITAS_DEV_OWNER: 'garbage' }).mode).toBe('parent');
  });

  test('the parent watch shuts down when the direct parent is gone', async () => {
    const h = harness({ identities: [], parentAlive: false });
    h.run({});
    await h.tick();
    expect(h.shutdowns).toEqual(['parent-exit']);
  });

  test('CI / test runs start no watch at all', () => {
    const h = harness({ identities: [] });
    const watch = startOwnerOrParentWatch(
      {
        env: {},
        ppid: 1234,
        skipParentWatch: true,
        isShuttingDown: () => false,
        shutdown: () => {},
      },
      {} as OwnerWatchDeps,
    );
    expect(watch.mode).toBe('none');
    expect(h.shutdowns).toEqual([]);
  });
});

describe('killRememberedDescendants', () => {
  test('nothing to kill: no kill request', () => {
    expect(
      killRememberedDescendants([], {
        readTableSync: () => ({ rows: [row(me, 1, '1')], portOwners: [], portOwnersKnown: true }),
        killSync: () => {
          throw new Error('must not be called');
        },
      }),
    ).toBeNull();
  });

  test('終了フックの待受照会に失敗すると記録済みの候補も停止しない', () => {
    const kills: KillRequest[] = [];
    const unresolved: string[] = [];
    killRememberedDescendants([{ pid: 9, birth: '639314700000000040', exe: 'bun.exe' }], {
      readTableSync: () => {
        throw new Error('timeout');
      },
      killSync: (r) => {
        kills.push(r);
        return { killed: [], targets: [] };
      },
      auditUnavailable: () => unresolved.push('port-owners-unavailable'),
    });
    expect(kills).toEqual([]);
    expect(unresolved).toEqual(['port-owners-unavailable']);
  });
});
