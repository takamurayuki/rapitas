/**
 * process-cwd/cwd-residue.test
 *
 * Task 1612: a leftover whose only link to the task worktree is its cwd is a
 * candidate only when the top of its in-worktree chain has lost its parent
 * (operator decision D1); investigation snapshots (_base-) are never read
 * (D2). Table and cwd reads are injected.
 */
import { describe, expect, test } from 'bun:test';
import { msToTicks } from '../../../../../scripts/process-kill/verified-kill.cjs';
import type { ProcessRow } from '../verified-kill';
import { findCwdResidue, type CwdResidueInput } from './cwd-residue';
import { parseCwdOutput, type CwdReadResult } from './read-process-cwd';

const WT = 'D:\\work\\app\\.worktrees\\task-1';
const OUT = 'C:\\Users\\me';
const END = Date.parse('2026-11-29T01:00:00Z');
const born = (offsetMs: number) => msToTicks(END + offsetMs);
const row = (pid: number, ppid: number, offsetMs = -60_000, exe = 'node.exe'): ProcessRow => ({
  pid: 900_000 + pid,
  ppid: ppid <= 0 ? ppid : 900_000 + ppid,
  birth: born(offsetMs),
  exe,
  cmd: `${exe} x.test.ts`,
});
const GONE = 99;

/** cwd per row (default WT); `null` means the process could not be read. */
async function find(
  rows: ProcessRow[],
  cwds: Record<number, string | null> = {},
  extra: Partial<CwdResidueInput> = {},
) {
  const asked: number[] = [];
  const result = await findCwdResidue({
    workdir: WT,
    rows,
    portOwners: [],
    sparePids: [],
    cutoff: BigInt(born(0)),
    readCwds: async (pids): Promise<CwdReadResult> => {
      asked.push(...pids);
      const found = new Map<number, { cwd: string; birth: string }>();
      for (const r of rows) {
        const given = cwds[r.pid - 900_000];
        const cwd = given === undefined ? WT : given;
        if (cwd !== null && pids.includes(r.pid)) found.set(r.pid, { cwd, birth: r.birth });
      }
      return { cwds: found, unreadable: pids.length - found.size };
    },
    ...extra,
  });
  return { pids: result.map((r) => r.pid - 900_000).sort((a, b) => a - b), asked };
}

describe('findCwdResidue', () => {
  test.each([WT, `${WT}\\rapitas-backend`, `${WT}\\`, WT.toUpperCase(), WT.replace(/\\/g, '/')])(
    'an orphan whose cwd is %s is a candidate',
    async (cwd) => {
      expect((await find([row(1, GONE)], { 1: cwd })).pids).toEqual([1]);
    },
  );

  test.each([`${WT}0`, `${WT}-b\\src`, 'D:\\work\\app', OUT])(
    'a cwd of %s is outside the worktree',
    async (cwd) => {
      expect((await find([row(1, GONE)], { 1: cwd })).pids).toEqual([]);
    },
  );

  test.each([
    ['alive with its cwd outside', OUT],
    ['alive but unreadable', null],
  ])('a parent %s keeps the child', async (_label, parentCwd) => {
    const rows = [row(1, GONE, -90_000), row(2, 1)];
    expect((await find(rows, { 1: parentCwd })).pids).toEqual([]);
  });

  test('a parent without a birth counts as alive; ppid 0 is never orphaned', async () => {
    const parent = { ...row(1, GONE, -90_000), birth: '' };
    expect((await find([parent, row(2, 1)])).pids).toEqual([]);
    expect((await find([row(3, 0)])).pids).toEqual([]);
  });

  test('a parent chain that loops is not a candidate', async () => {
    expect((await find([row(1, 2), row(2, 1)])).pids).toEqual([]);
  });

  test('a reused parent PID (born after the child) counts as gone', async () => {
    const rows = [row(1, GONE, -1_000), row(2, 1, -60_000)];
    expect((await find(rows, { 1: OUT })).pids).toEqual([2]);
  });

  test('a parent born at the same tick is still the parent', async () => {
    expect((await find([row(1, GONE), row(2, 1)], { 1: OUT })).pids).toEqual([]);
  });

  test('the whole in-worktree chain follows its orphaned top', async () => {
    const rows = [row(1, GONE, -90_000), row(2, 1, -80_000), row(3, 2)];
    expect((await find(rows)).pids).toEqual([1, 2, 3]);
  });

  test('a read whose birth differs from the table is discarded', async () => {
    const rows = [row(1, GONE)];
    const readCwds = async () => ({
      cwds: new Map([[rows[0].pid, { cwd: WT, birth: born(-5) }]]),
      unreadable: 0,
    });
    expect((await find(rows, {}, { readCwds })).pids).toEqual([]);
  });

  test('the phase end is inclusive; later processes are not even read', async () => {
    const { pids, asked } = await find([row(1, GONE, 0), row(2, GONE, 1)]);
    expect(pids).toEqual([1]);
    expect(asked).not.toContain(900_002);
  });

  test('a live agent child and the 3001 listener with its child stay', async () => {
    const agent = row(1, GONE, -90_000);
    const backend = row(3, GONE, -90_000, 'bun.exe');
    const rows = [agent, row(2, 1), backend, row(4, 3)];
    const { pids, asked } = await find(
      rows,
      {},
      {
        sparePids: [agent.pid],
        portOwners: [backend.pid],
      },
    );
    expect(pids).toEqual([]);
    expect(asked).not.toContain(agent.pid);
    expect(asked).not.toContain(backend.pid);
  });

  test.each(['explorer.exe', 'WindowsTerminal.exe'])(
    'a child of a protected %s stays',
    async (exe) => {
      expect((await find([row(1, GONE, -90_000, exe), row(2, 1)])).pids).toEqual([]);
    },
  );

  test('an investigation snapshot (_base-) is never read', async () => {
    for (const workdir of ['D:\\work\\app\\.worktrees\\_base-1695', `${WT}\\..\\_BASE-2\\`]) {
      const { pids, asked } = await find([row(1, GONE)], {}, { workdir });
      expect(pids).toEqual([]);
      expect(asked).toEqual([]);
    }
  });

  test('no rows or no reader reads nothing', async () => {
    expect((await find([])).asked).toEqual([]);
    expect((await find([row(1, GONE)], {}, { readCwds: undefined })).pids).toEqual([]);
  });

  test('a failing read yields no candidate instead of throwing', async () => {
    const readCwds = async () => {
      throw new Error('timed out');
    };
    expect((await find([row(1, GONE)], {}, { readCwds })).pids).toEqual([]);
  });
});

describe('a directory change racing the read (task 1612 review)', () => {
  // [sweeping, torn first read, second read]: the torn read alone would match.
  test.each([
    [WT, WT, `${WT}0\\`],
    ['D:\\work\\task-a', 'D:\\work\\task-a', 'D:\\work\\task-a-other\\'],
  ])('sweeping %s does not stop a process that moved elsewhere', async (workdir, torn, settled) => {
    const rows = [row(1, GONE)];
    const readCwds = async () =>
      parseCwdOutput(
        JSON.stringify({
          rows: [{ pid: rows[0].pid, cwd: torn, check: settled, birth: rows[0].birth }],
        }),
      );
    expect((await find(rows, {}, { workdir, readCwds })).pids).toEqual([]);
  });
});
